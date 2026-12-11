import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand, Scheduler } from "../../adapter/storage/scheduler.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { AggregatesRuntime, CommandOf } from "../aggregate/runtime.ts";
import { processStateHistory } from "../aggregate/stored-types.ts";
import { scheduledCommandOf, upcastCommand } from "../command/stored-commands.ts";
import { personNamedBy } from "../personal-data/marks.ts";
import { lifecycleStateOf } from "../personal-data/process-state.ts";
import { PROCESS_STATE_TYPES, processOfStream } from "../process/lifecycle.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { StoredSamples } from "./format.ts";
import { createRedactor } from "./redaction.ts";
import { shapeOf } from "./shape.ts";

/** How many samples of distinct shape `captureStoredSamples` keeps per type and version. */
export const DEFAULT_SAMPLES_PER_VERSION = 5;

const PAGE = 1_000;

// The payload in the shape its command takes now, its sealed values unopened; as stored when the
// upcasts throw on it.
const currentShapeOf = (of: CommandOf, entry: ScheduledCommand): unknown => {
  try {
    return upcastCommand({ of, stored: scheduledCommandOf(entry), payload: entry.command.payload });
  } catch {
    return entry.command.payload;
  }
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
      const persons = event.person === null ? [] : [event.person];
      const process = processOfStream(event.aggregateType);
      if (process !== null) {
        const state = PROCESS_STATE_TYPES.has(event.type) ? lifecycleStateOf(event.payload) : null;
        if (state === null || processStateHistory(aggregates, event.aggregateType) === null) {
          continue;
        }
        const dot = process.indexOf(".");
        const aggregateType = process.slice(0, dot);
        const name = process.slice(dot + 1);
        const { schemaVersion } = event.metadata;
        if (!admits(["state", aggregateType, name, schemaVersion], state, persons)) continue;
        processStates.push({
          aggregateType,
          process: name,
          schemaVersion,
          type: event.type,
          aggregateId: String(redact({ value: event.aggregateId, persons })),
          timestamp: event.timestamp,
          version: event.version,
          state: redact({ value: state, persons }),
        });
        continue;
      }
      if (event.metadata.system) continue;
      const lineage = aggregates.byName[event.aggregateType]?.lineage.get(event.type);
      if (lineage === undefined || lineage.retired) continue;
      const { schemaVersion } = event.metadata;
      if (!admits([event.aggregateType, event.type, schemaVersion], event.payload, persons)) {
        continue;
      }
      events.push({
        aggregateType: event.aggregateType,
        type: event.type,
        schemaVersion,
        aggregateId: String(redact({ value: event.aggregateId, persons })),
        timestamp: event.timestamp,
        version: event.version,
        payload: redact({ value: event.payload, persons }),
      });
    }
  }

  // Whoever its sealed fields belong to, and whom its marks name though it seals nothing, as an
  // event's `person` does: `persons` holds only the former. The marks are today's, so they name
  // the person in the payload's current shape; read in its stored shape too, they still find the
  // stored id when an upcaster changes the value it carries over.
  const personsOf = (entry: ScheduledCommand): readonly string[] => {
    const { command, persons = [] } = entry;
    const sealed = persons.map(({ person }) => person);
    const of = aggregates.commandLineage.get(command.type);
    const marks = of?.command.personal ?? null;
    if (of === undefined || marks === null) return sealed;
    const namedIn = (payload: unknown): string | null => {
      if (!isRecord(payload)) return null;
      return marks.person === null ? command.aggregateId : personNamedBy(payload[marks.person]);
    };
    const named = [namedIn(command.payload), namedIn(currentShapeOf(of, entry))];
    return [...sealed, ...named.filter((person) => person !== null)];
  };

  // The scan pages by key, not by age: per type and version keep the oldest command of each
  // shape, and when there are more shapes than perVersion evict the one whose oldest command
  // is youngest, so memory stays bounded and what is left is the oldest shapes.
  const ageOf = (entry: ScheduledCommand): string => entry.scheduledAt ?? entry.executeAt;
  const olderThan = (a: ScheduledCommand, b: ScheduledCommand): number =>
    Date.parse(ageOf(a)) - Date.parse(ageOf(b)) ||
    (a.dedupeKey < b.dedupeKey ? -1 : a.dedupeKey > b.dedupeKey ? 1 : 0);
  const oldestOfShape = new Map<string, Map<string, ScheduledCommand>>();
  let afterKey: string | undefined;
  for (;;) {
    const page = await scheduler.scan({ after: afterKey, limit: PAGE });
    if (page.length === 0) break;
    for (const entry of page) {
      afterKey = entry.dedupeKey;
      const { command, schemaVersion } = entry;
      if (!aggregates.commandLineage.has(command.type)) continue;
      const persons = personsOf(entry);
      const shape = shapeOf(createRedactor()({ value: command.payload, persons }));
      const group = JSON.stringify([command.type, schemaVersion]);
      const shapes = oldestOfShape.get(group) ?? new Map<string, ScheduledCommand>();
      oldestOfShape.set(group, shapes);
      const kept = shapes.get(shape);
      if (kept !== undefined && olderThan(entry, kept) >= 0) continue;
      shapes.set(shape, entry);
      if (shapes.size <= perVersion) continue;
      const [youngest] = [...shapes].sort(([, a], [, b]) => olderThan(b, a));
      if (youngest !== undefined) shapes.delete(youngest[0]);
    }
  }
  const survivors = [...oldestOfShape.values()].flatMap((shapes) => [...shapes.values()]);
  for (const entry of survivors.sort(olderThan)) {
    const { command, schemaVersion } = entry;
    const persons = personsOf(entry);
    if (!admits(["command", command.type, schemaVersion], command.payload, persons)) continue;
    scheduledCommands.push({
      type: command.type,
      schemaVersion,
      aggregateId: String(redact({ value: command.aggregateId, persons })),
      timestamp: ageOf(entry),
      payload: redact({ value: command.payload, persons }),
    });
  }
  return { events, processStates, scheduledCommands };
};
