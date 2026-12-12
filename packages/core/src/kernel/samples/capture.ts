import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand, Scheduler } from "../../adapter/storage/scheduler.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { shapeRuntimeOf } from "../aggregate/stored-types.ts";
import { scheduledCommandOf } from "../command/stored-commands.ts";
import { olderCommandShapeOf } from "../personal-data/command-shapes.ts";
import { type PersonalMarks, personNamedBy } from "../personal-data/marks.ts";
import { olderShapeOf } from "../personal-data/older-shapes.ts";
import { lifecycleStateOf, statePersonOf } from "../personal-data/process-state.ts";
import { PROCESS_STATE_TYPES, processOfStream } from "../process/lifecycle.ts";
import { type AsBackfilled, asBackfilled } from "./as-backfilled.ts";
import type { StoredSamples } from "./format.ts";
import { createRedactor } from "./redaction.ts";
import { shapeOf } from "./shape.ts";

/** How many samples of distinct shape `captureStoredSamples` keeps per type and version. */
export const DEFAULT_SAMPLES_PER_VERSION = 5;

const PAGE = 1_000;

interface KeptCommand {
  readonly entry: ScheduledCommand;
  readonly backfilled: AsBackfilled;
}

// Whom an event's or a command's payload names: the field the marks name, or else its aggregate.
const payloadPersonOf =
  (aggregateId: string) =>
  (fields: Readonly<Record<string, unknown>>, marks: PersonalMarks): string | null =>
    marks.person === null ? aggregateId : personNamedBy(fields[marks.person]);

// An event's payload, or the state a process's lifecycle event carries, as the backfill leaves it,
// and whom it names: the event's person too, whoever the marks name.
const eventAsBackfilled = (
  aggregates: Pick<AggregatesRuntime, "byName">,
  event: StoredEvent,
  held: unknown,
): AsBackfilled => {
  const state = processOfStream(event.aggregateType) !== null;
  const { held: cleared, persons } = asBackfilled({
    held,
    marks: shapeRuntimeOf({ aggregates, event })?.personal ?? null,
    shape: olderShapeOf({ event, aggregates }),
    personIn: state
      ? (fields, marks) => statePersonOf({ marks, state: fields, instanceId: event.aggregateId })
      : payloadPersonOf(event.aggregateId),
  });
  return { held: cleared, persons: event.person === null ? persons : [event.person, ...persons] };
};

export interface CaptureStoredSamplesOptions {
  /**
   * The most samples kept for each event type, process and scheduled command type, per schema
   * version, each of a shape the others lack. A positive whole number; defaults to
   * `DEFAULT_SAMPLES_PER_VERSION`.
   */
  readonly perVersion?: number;
}

/** What `captureStoredSamples` reads from the store: the samples of a file, before it is stamped with its format and version. */
export type CapturedSamples = Omit<StoredSamples, "format" | "version">;

export interface CaptureStoredSamplesArgs extends CaptureStoredSamplesOptions {
  /** The store as written, not the upcasting one handlers read through. */
  readonly eventStore: EventStore;
  /** The scheduler as written, whose commands hold their payload as stored. */
  readonly scheduler: Pick<Scheduler, "scan">;
  readonly aggregates: Pick<AggregatesRuntime, "byName" | "commandLineage">;
}

export interface CaptureStoredSamplesFunction {
  (args: CaptureStoredSamplesArgs): Promise<CapturedSamples>;
}

export const captureStoredSamples: CaptureStoredSamplesFunction = async ({
  eventStore,
  scheduler,
  aggregates,
  perVersion = DEFAULT_SAMPLES_PER_VERSION,
}) => {
  if (!Number.isSafeInteger(perVersion) || perVersion < 1) {
    throw new ValidationError("Invalid capture of stored samples", [
      { path: ["perVersion"], message: "Expected a positive whole number" },
    ]);
  }
  const redact = createRedactor();
  const seen = new Map<string, Set<string>>();
  const events: CapturedSamples["events"][number][] = [];
  const processStates: CapturedSamples["processStates"][number][] = [];
  const scheduledCommands: CapturedSamples["scheduledCommands"][number][] = [];

  // Whether a value of the key's kind, type and version is a new shape and there is room for it.
  // Shaped on a redactor of its own: only a sample kept gives the file's redactor an id to stand
  // in for.
  const admits = (key: readonly unknown[], value: unknown, persons: readonly string[]): boolean => {
    const shape = shapeOf(createRedactor()({ value, persons }));
    const id = JSON.stringify(key);
    const shapes = seen.get(id) ?? new Set<string>();
    seen.set(id, shapes);
    if (shapes.size >= perVersion || shapes.has(shape)) return false;
    shapes.add(shape);
    return true;
  };

  let after = 0;
  for (;;) {
    const page = await eventStore.readAll({ afterPosition: after, limit: PAGE });
    if (page.length === 0) break;
    for (const event of page) {
      after = event.position;
      const process = processOfStream(event.aggregateType);
      if (process !== null) {
        const state = PROCESS_STATE_TYPES.has(event.type) ? lifecycleStateOf(event.payload) : null;
        if (state === null || shapeRuntimeOf({ aggregates, event }) === null) continue;
        const dot = process.indexOf(".");
        const aggregateType = process.slice(0, dot);
        const name = process.slice(dot + 1);
        const { schemaVersion } = event.metadata;
        const { held, persons } = eventAsBackfilled(aggregates, event, state);
        if (!admits(["state", aggregateType, name, schemaVersion], held, persons)) continue;
        processStates.push({
          aggregateType,
          process: name,
          schemaVersion,
          type: event.type,
          aggregateId: String(redact({ value: event.aggregateId, persons })),
          timestamp: event.timestamp,
          version: event.version,
          state: redact({ value: held, persons }),
        });
        continue;
      }
      if (event.metadata.system) continue;
      const lineage = aggregates.byName[event.aggregateType]?.lineage.get(event.type);
      if (lineage === undefined || lineage.retired) continue;
      const { schemaVersion } = event.metadata;
      const { held, persons } = eventAsBackfilled(aggregates, event, event.payload);
      if (!admits([event.aggregateType, event.type, schemaVersion], held, persons)) continue;
      events.push({
        aggregateType: event.aggregateType,
        type: event.type,
        schemaVersion,
        aggregateId: String(redact({ value: event.aggregateId, persons })),
        timestamp: event.timestamp,
        version: event.version,
        payload: redact({ value: held, persons }),
      });
    }
  }

  // Its payload as the backfill leaves it, and whom it names: whoever its sealed fields belong to,
  // which `persons` holds, and whom its marks name though it seals nothing, as an event's `person`
  // does.
  const commandAsBackfilled = (entry: ScheduledCommand): AsBackfilled => {
    const { command, persons = [] } = entry;
    const of = aggregates.commandLineage.get(command.type);
    const { held, persons: named } = asBackfilled({
      held: command.payload,
      marks: of?.command.personal ?? null,
      shape:
        of === undefined ? null : olderCommandShapeOf({ of, stored: scheduledCommandOf(entry) }),
      personIn: payloadPersonOf(command.aggregateId),
    });
    return { held, persons: [...persons.map(({ person }) => person), ...named] };
  };

  // The scan pages by key, not by age: per type and version keep the oldest command of each
  // shape, and when there are more shapes than perVersion evict the one whose oldest command
  // is youngest, so memory stays bounded and what is left is the oldest shapes.
  const ageOf = (entry: ScheduledCommand): string => entry.scheduledAt ?? entry.executeAt;
  const olderThan = (a: ScheduledCommand, b: ScheduledCommand): number =>
    Date.parse(ageOf(a)) - Date.parse(ageOf(b)) ||
    (a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0);
  const oldestOfShape = new Map<string, Map<string, KeptCommand>>();
  let afterKey: string | undefined;
  for (;;) {
    const page = await scheduler.scan({ after: afterKey, limit: PAGE });
    if (page.length === 0) break;
    for (const entry of page) {
      afterKey = entry.dedupeKey;
      const { command, schemaVersion } = entry;
      if (!aggregates.commandLineage.has(command.type)) continue;
      const backfilled = commandAsBackfilled(entry);
      const shape = shapeOf(
        createRedactor()({ value: backfilled.held, persons: backfilled.persons }),
      );
      const group = JSON.stringify([command.type, schemaVersion]);
      const shapes = oldestOfShape.get(group) ?? new Map<string, KeptCommand>();
      oldestOfShape.set(group, shapes);
      const kept = shapes.get(shape);
      if (kept !== undefined && olderThan(entry, kept.entry) >= 0) continue;
      shapes.set(shape, { entry, backfilled });
      if (shapes.size <= perVersion) continue;
      const [youngest] = [...shapes].sort(([, a], [, b]) => olderThan(b.entry, a.entry));
      if (youngest !== undefined) shapes.delete(youngest[0]);
    }
  }
  const survivors = [...oldestOfShape.values()].flatMap((shapes) => [...shapes.values()]);
  for (const { entry, backfilled } of survivors.sort((a, b) => olderThan(a.entry, b.entry))) {
    const { command, schemaVersion } = entry;
    const { held, persons } = backfilled;
    if (!admits(["command", command.type, schemaVersion], held, persons)) continue;
    scheduledCommands.push({
      type: command.type,
      schemaVersion,
      aggregateId: String(redact({ value: command.aggregateId, persons })),
      timestamp: ageOf(entry),
      payload: redact({ value: held, persons }),
    });
  }
  return { events, processStates, scheduledCommands };
};
