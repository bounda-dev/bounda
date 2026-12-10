/**
 * Why a sample cannot be read: `"unknown"`, no event, process or command of the app has that name,
 * current or former; `"ahead"`, its schema version is past what this code reads; `"upcast"`, an
 * upcast threw on it; `"schema"`, the current schema refuses what the upcasts made of it.
 */
export type StoredSampleReason = "unknown" | "ahead" | "upcast" | "schema";

/** The part of a samples file a problem is about. */
export type StoredSampleKind = "event" | "processState" | "scheduledCommand";

/**
 * One reason today's code cannot read a stored sample. `type` is the event type, the process or the
 * scheduled command type as stored, `index` the sample's place in its list of the file.
 */
export interface StoredSampleProblem {
  readonly kind: StoredSampleKind;
  readonly aggregateType?: string;
  readonly type: string;
  readonly schemaVersion: number;
  readonly index: number;
  readonly reason: StoredSampleReason;
  /** The field of the current schema that refused the value, dotted; for `"schema"` only. */
  readonly path?: string;
  readonly message: string;
}
