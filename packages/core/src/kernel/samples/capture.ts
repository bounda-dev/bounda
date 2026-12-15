import { codePointOrder } from "../../adapter/sql/order.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand, Scheduler } from "../../adapter/storage/scheduler.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime, CommandOf, ShapeRuntime } from "../aggregate/runtime.ts";
import { shapeRuntimeOf } from "../aggregate/stored-types.ts";
import { scheduledCommandOf } from "../command/stored-commands.ts";
import { olderCommandShapeOf } from "../personal-data/command-shapes.ts";
import { type PersonalMarks, personNamedBy } from "../personal-data/marks.ts";
import { olderShapeOf } from "../personal-data/older-shapes.ts";
import { lifecycleStateOf, statePersonOf } from "../personal-data/process-state.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { type AsBackfilled, type AsBackfilledArgs, asBackfilled } from "./as-backfilled.ts";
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

// An event's payload, or the state a process's lifecycle event carries, which `runtime` reads, as
// the backfill leaves it, and whom it names: the event's person too, whoever the marks name.
const eventAsBackfilled = (
  aggregates: Pick<AggregatesRuntime, "byName">,
  event: StoredEvent,
  runtime: ShapeRuntime,
  held: unknown,
  personIn: AsBackfilledArgs["personIn"],
): AsBackfilled => {
  const { held: cleared, persons } = asBackfilled({
    held,
    marks: runtime.personal,
    shape: olderShapeOf({ event, aggregates }),
    personIn,
  });
  return { held: cleared, persons: event.person === null ? persons : [event.person, ...persons] };
};

interface AdmitsFunction {
  (key: readonly unknown[], value: unknown, persons: readonly string[]): boolean;
}

// Whether a value of the key's type and version is a new shape and there is room for it. Shaped on
// a redactor of its own: only a sample kept gives the file's redactor an id to stand in for.
const admitting = (perVersion: number): AdmitsFunction => {
  const seen = new Map<string, Set<string>>();
  return (key, value, persons) => {
    const shape = shapeOf(createRedactor()({ value, persons }));
    const id = JSON.stringify(key);
    const shapes = seen.get(id) ?? new Set<string>();
    seen.set(id, shapes);
    if (shapes.size >= perVersion || shapes.has(shape)) return false;
    shapes.add(shape);
    return true;
  };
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
  const admitsEvent = admitting(perVersion);
  const admitsState = admitting(perVersion);
  const events: CapturedSamples["events"][number][] = [];
  const processStates: CapturedSamples["processStates"][number][] = [];
  const scheduledCommands: CapturedSamples["scheduledCommands"][number][] = [];

  let after = 0;
  for (;;) {
    const page = await eventStore.readAll({ afterPosition: after, limit: PAGE });
    if (page.length === 0) break;
    for (const event of page) {
      after = event.position;
      // `null` for the runtime's own events, a retired type, a lifecycle event that carries no
      // state, and what this code no longer has.
      const runtime = shapeRuntimeOf({ aggregates, event });
      if (runtime === null) continue;
      const { schemaVersion } = event.metadata;
      const process = processOfStream(event.aggregateType);
      if (process !== null) {
        const state = lifecycleStateOf(event.payload);
        if (state === null) continue;
        const dot = process.indexOf(".");
        const aggregateType = process.slice(0, dot);
        const name = process.slice(dot + 1);
        const { held, persons } = eventAsBackfilled(
          aggregates,
          event,
          runtime,
          state,
          (fields, marks) => statePersonOf({ marks, state: fields, instanceId: event.aggregateId }),
        );
        if (!admitsState([aggregateType, name, schemaVersion], held, persons)) continue;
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
      const { held, persons } = eventAsBackfilled(
        aggregates,
        event,
        runtime,
        event.payload,
        payloadPersonOf(event.aggregateId),
      );
      if (!admitsEvent([event.aggregateType, event.type, schemaVersion], held, persons)) continue;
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
  const commandAsBackfilled = (entry: ScheduledCommand, of: CommandOf): AsBackfilled => {
    const { command, persons = [] } = entry;
    const { held, persons: named } = asBackfilled({
      held: command.payload,
      marks: of.command.personal,
      shape: olderCommandShapeOf({ of, stored: scheduledCommandOf(entry) }),
      personIn: payloadPersonOf(command.aggregateId),
    });
    return { held, persons: [...persons.map(({ person }) => person), ...named] };
  };

  // The scan pages by key, not by age: per type and version keep the oldest command of each
  // shape, the first scanned of those as old, and past perVersion shapes evict those whose oldest
  // command is youngest, so memory stays bounded and what is left is the oldest shapes.
  const ageOf = (entry: ScheduledCommand): string => entry.scheduledAt ?? entry.executeAt;
  const olderThan = (a: ScheduledCommand, b: ScheduledCommand): number =>
    Date.parse(ageOf(a)) - Date.parse(ageOf(b)) || codePointOrder(a.dedupeKey, b.dedupeKey);
  const oldestOfShape = new Map<string, Map<string, KeptCommand>>();
  let afterKey: string | undefined;
  for (;;) {
    const page = await scheduler.scan({ after: afterKey, limit: PAGE });
    if (page.length === 0) break;
    for (const entry of page) {
      afterKey = entry.dedupeKey;
      const { command, schemaVersion } = entry;
      const of = aggregates.commandLineage.get(command.type);
      if (of === undefined) continue;
      const backfilled = commandAsBackfilled(entry, of);
      const shape = shapeOf(
        createRedactor()({ value: backfilled.held, persons: backfilled.persons }),
      );
      const group = JSON.stringify([command.type, schemaVersion]);
      const shapes = oldestOfShape.get(group) ?? new Map<string, KeptCommand>();
      oldestOfShape.set(group, shapes);
      const kept = shapes.get(shape);
      if (kept !== undefined && Date.parse(ageOf(entry)) >= Date.parse(ageOf(kept.entry))) continue;
      shapes.set(shape, { entry, backfilled });
      const oldestFirst = [...shapes].sort(([, a], [, b]) => olderThan(a.entry, b.entry));
      for (const [evicted] of oldestFirst.slice(perVersion)) shapes.delete(evicted);
    }
  }
  const survivors = [...oldestOfShape.values()].flatMap((shapes) => [...shapes.values()]);
  for (const { entry, backfilled } of survivors.sort((a, b) => olderThan(a.entry, b.entry))) {
    const { command, schemaVersion } = entry;
    const { held, persons } = backfilled;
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
