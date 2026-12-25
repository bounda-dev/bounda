import { SealedElsewhereError } from "../../contracts/errors.ts";

type Kind =
  | "event"
  | "command"
  | "deadLetter"
  | "subscriberFailure"
  | "answer"
  | "snapshot"
  | "readModel";

/**
 * Where a sealed value is kept: the kind of record, what tells the record from every other of its
 * kind, and the field that holds it. A value is sealed with its place authenticated beside it, so an
 * envelope copied into another record or field never opens there. Every part is as the store keeps
 * it, under names no rename changes.
 */
export type SealedPlace = readonly [kind: Kind, ...parts: (string | number)[]];

/**
 * Where a sealed value was found, and whom the record that holds it names: whoever a record names is
 * who it is handed out for, listed for and withheld for, so it opens for nobody else.
 */
export interface SealedAt {
  readonly place: SealedPlace;
  readonly named: readonly string[];
}

/**
 * Of the fields of one record, `index` for a value a field holds a list of.
 */
export interface FieldPlaces {
  (field: string, index?: number): SealedAt;
}

const RECORDS: Readonly<Record<Kind, (parts: readonly (string | number)[]) => string>> = {
  event: ([id, type, stream, aggregateId]) => `event ${id} (${type} of ${stream}:${aggregateId})`,
  command: ([dedupeKey, type]) => `command ${type}, scheduled as ${dedupeKey}`,
  deadLetter: ([id]) => `dead letter ${id}`,
  subscriberFailure: ([subscriber, eventId]) =>
    `the last failure of subscriber ${subscriber}, on event ${eventId}`,
  answer: ([filed]) => `the remembered answer ${filed}`,
  snapshot: ([stream, aggregateId]) => `the snapshot of ${stream}:${aggregateId}`,
  // Never which: its key may be personal, and the whole read model is rebuilt anyway.
  readModel: ([readModel]) => `a row of read model ${readModel}`,
};

const FIELD_AT: Readonly<Partial<Record<Kind, number>>> = {
  event: 4,
  command: 3,
  deadLetter: 1,
  subscriberFailure: 2,
  readModel: 2,
};

// What a record sealed whole keeps the value in.
const WHOLE: Readonly<Partial<Record<Kind, string>>> = { answer: "answer", snapshot: "state" };

export interface SealedElsewhereFunction {
  (place: SealedPlace, cause?: unknown): SealedElsewhereError;
}

export const sealedElsewhere: SealedElsewhereFunction = ([kind, ...parts], cause) =>
  new SealedElsewhereError(
    {
      record: RECORDS[kind](parts),
      field: WHOLE[kind] ?? parts.slice(FIELD_AT[kind]).join("."),
    },
    cause === undefined ? undefined : { cause },
  );

export interface UnlessElsewhereFunction {
  <Opened>(
    opening: Promise<Opened>,
    met?: (error: SealedElsewhereError) => void,
  ): Promise<Opened | null>;
}

/**
 * What `opening` resolves to, `null` when it meets a value sealed elsewhere, which `met` is told:
 * for work over many records, which one of them never stops.
 */
export const unlessElsewhere: UnlessElsewhereFunction = async (opening, met) => {
  try {
    return await opening;
  } catch (error) {
    if (!(error instanceof SealedElsewhereError)) throw error;
    met?.(error);
    return null;
  }
};
