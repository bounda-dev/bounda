import type { EventStore } from "../../adapter/storage/event-store.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { processOfStream } from "../process/lifecycle.ts";
import type { StoredSamples } from "./format.ts";
import { createRedactor } from "./redaction.ts";
import { shapeOf } from "./shape.ts";

/** How many samples of distinct shape `captureStoredSamples` keeps per type and version. */
export const DEFAULT_SAMPLES_PER_VERSION = 5;

const PAGE = 1_000;

export interface CaptureStoredSamplesOptions {
  /**
   * The most samples kept for each event type and schema version, each of a shape the others
   * lack. A positive whole number; defaults to `DEFAULT_SAMPLES_PER_VERSION`.
   */
  readonly perVersion?: number;
}

/** What `captureStoredSamples` reads from the store: the samples of a file, before it is stamped with its format and version. */
export type CapturedSamples = Omit<StoredSamples, "format" | "version">;

export interface CaptureStoredSamplesArgs extends CaptureStoredSamplesOptions {
  /** The store as written, not the upcasting one handlers read through. */
  readonly eventStore: EventStore;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface CaptureStoredSamplesFunction {
  (args: CaptureStoredSamplesArgs): Promise<CapturedSamples>;
}

export const captureStoredSamples: CaptureStoredSamplesFunction = async ({
  eventStore,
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

  let after = 0;
  for (;;) {
    const page = await eventStore.readAll({ afterPosition: after, limit: PAGE });
    if (page.length === 0) break;
    for (const event of page) {
      after = event.position;
      if (event.metadata.system || processOfStream(event.aggregateType) !== null) continue;
      const lineage = aggregates.byName[event.aggregateType]?.lineage.get(event.type);
      if (lineage === undefined || lineage.retired) continue;
      const persons = event.person === null ? [] : [event.person];
      // Shaped on a redactor of its own: only a sample kept gives the file's redactor an id to
      // stand in for.
      const shape = shapeOf(createRedactor()({ value: event.payload, persons }));
      const key = JSON.stringify([event.aggregateType, event.type, event.metadata.schemaVersion]);
      const shapes = seen.get(key) ?? new Set<string>();
      seen.set(key, shapes);
      if (shapes.size >= perVersion || shapes.has(shape)) continue;
      shapes.add(shape);
      events.push({
        aggregateType: event.aggregateType,
        type: event.type,
        schemaVersion: event.metadata.schemaVersion,
        aggregateId: String(redact({ value: event.aggregateId, persons })),
        timestamp: event.timestamp,
        payload: redact({ value: event.payload, persons }),
      });
    }
  }
  return { events, processStates: [], scheduledCommands: [] };
};
