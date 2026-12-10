import { z } from "zod";

export const STORED_SAMPLES_FORMAT = "bounda-stored-samples";
export const STORED_SAMPLES_VERSION = 1;

export interface EventSample {
  readonly aggregateType: string;
  readonly type: string;
  readonly schemaVersion: number;
  readonly aggregateId: string;
  readonly timestamp: string;
  /** The event's position in its stream, which an upcast reads as `context.version`. */
  readonly version: number;
  readonly payload: unknown;
}

export interface ProcessStateSample {
  readonly aggregateType: string;
  readonly process: string;
  readonly schemaVersion: number;
  /** The lifecycle event that held the state, as an upcast of it reads it from its context. */
  readonly type: string;
  readonly aggregateId: string;
  readonly timestamp: string;
  readonly version: number;
  readonly state: unknown;
}

export interface ScheduledCommandSample {
  readonly type: string;
  readonly schemaVersion: number;
  readonly aggregateId: string;
  readonly timestamp: string;
  readonly payload: unknown;
}

export interface StoredSamples {
  readonly format: typeof STORED_SAMPLES_FORMAT;
  readonly version: typeof STORED_SAMPLES_VERSION;
  readonly events: readonly EventSample[];
  readonly processStates: readonly ProcessStateSample[];
  readonly scheduledCommands: readonly ScheduledCommandSample[];
}

const version = z.number().int().positive();

export const storedSamplesSchema: z.ZodType<StoredSamples> = z.strictObject({
  format: z.literal(STORED_SAMPLES_FORMAT),
  version: z.literal(STORED_SAMPLES_VERSION),
  events: z.array(
    z.strictObject({
      aggregateType: z.string(),
      type: z.string(),
      schemaVersion: version,
      aggregateId: z.string(),
      version,
      timestamp: z.string(),
      payload: z.json(),
    }),
  ),
  processStates: z.array(
    z.strictObject({
      aggregateType: z.string(),
      process: z.string(),
      schemaVersion: version,
      type: z.string(),
      aggregateId: z.string(),
      version,
      timestamp: z.string(),
      state: z.json(),
    }),
  ),
  scheduledCommands: z.array(
    z.strictObject({
      type: z.string(),
      schemaVersion: version,
      aggregateId: z.string(),
      timestamp: z.string(),
      payload: z.json(),
    }),
  ),
});

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0;

interface SortKey {
  readonly scope: string;
  readonly name: string;
  readonly schemaVersion: number;
}

const byKey = (left: SortKey, right: SortKey): number =>
  compareText(left.scope, right.scope) ||
  compareText(left.name, right.name) ||
  left.schemaVersion - right.schemaVersion;

export interface SerializeStoredSamplesFunction {
  (samples: Omit<StoredSamples, "format" | "version">): string;
}

const sortedKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortedKeys);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.keys(value)
        .sort(compareText)
        .map((key) => [key, sortedKeys(Reflect.get(value, key))]),
    );
  }
  return value;
};

/**
 * The text of a stored-samples file for what `app.captureStoredSamples()` returned: the same text
 * for the same samples, ready to commit, ending in a newline.
 */
export const serializeStoredSamples: SerializeStoredSamplesFunction = (samples) => {
  const file: StoredSamples = {
    format: STORED_SAMPLES_FORMAT,
    version: STORED_SAMPLES_VERSION,
    events: samples.events
      .toSorted((left, right) =>
        byKey(
          { scope: left.aggregateType, name: left.type, schemaVersion: left.schemaVersion },
          { scope: right.aggregateType, name: right.type, schemaVersion: right.schemaVersion },
        ),
      )
      .map((sample) => ({
        aggregateType: sample.aggregateType,
        type: sample.type,
        schemaVersion: sample.schemaVersion,
        aggregateId: sample.aggregateId,
        version: sample.version,
        timestamp: sample.timestamp,
        payload: sortedKeys(sample.payload),
      })),
    processStates: samples.processStates
      .toSorted((left, right) =>
        byKey(
          { scope: left.aggregateType, name: left.process, schemaVersion: left.schemaVersion },
          { scope: right.aggregateType, name: right.process, schemaVersion: right.schemaVersion },
        ),
      )
      .map((sample) => ({
        aggregateType: sample.aggregateType,
        process: sample.process,
        schemaVersion: sample.schemaVersion,
        type: sample.type,
        aggregateId: sample.aggregateId,
        version: sample.version,
        timestamp: sample.timestamp,
        state: sortedKeys(sample.state),
      })),
    scheduledCommands: samples.scheduledCommands
      .toSorted((left, right) =>
        byKey(
          { scope: "", name: left.type, schemaVersion: left.schemaVersion },
          { scope: "", name: right.type, schemaVersion: right.schemaVersion },
        ),
      )
      .map((sample) => ({
        type: sample.type,
        schemaVersion: sample.schemaVersion,
        aggregateId: sample.aggregateId,
        timestamp: sample.timestamp,
        payload: sortedKeys(sample.payload),
      })),
  };
  return `${JSON.stringify(file, null, 2)}\n`;
};
