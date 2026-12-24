import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { IdempotencyRecord } from "../../adapter/storage/idempotency-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { Snapshot } from "../../adapter/storage/snapshot-store.ts";
import type { StoredSubscriberFailure } from "../../adapter/storage/subscriber-failure-store.ts";
import { SealedElsewhereError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { storedTypeOf } from "../aggregate/as-stored.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";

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

export interface EventPlacesFunction {
  (
    aggregates: Pick<AggregatesRuntime, "storedStream">,
    event: Pick<StoredEvent, "id" | "aggregateType" | "aggregateId" | "type" | "person">,
  ): FieldPlaces;
}

/**
 * Of an event with the fields the store keeps: those of its payload, or of the state a process's
 * lifecycle event carries. A read may have named its type as now, never its fields.
 */
export const eventPlaces: EventPlacesFunction = (aggregates, event) => {
  const { id, aggregateType, aggregateId, person } = event;
  const stream = aggregates.storedStream(aggregateType);
  const type = storedTypeOf(event as StoredEvent);
  const named = person === null ? [] : [person];
  return (field) => ({ place: ["event", id, type, stream, aggregateId, field], named });
};

export interface StoredCommandIdentity {
  /**
   * What it was scheduled under, which its dead letter keeps as its event's id.
   */
  readonly dedupeKey: string;
  readonly type: string;
  readonly aggregateId: string;
  readonly persons?: readonly Pick<KeyedPerson, "person">[] | undefined;
}

export interface CommandPlacesFunction {
  (command: StoredCommandIdentity): FieldPlaces;
}

/**
 * Of the payload of a stored command, the same while it is scheduled and in the dead letter it
 * leaves.
 */
export const commandPlaces: CommandPlacesFunction = ({
  dedupeKey,
  type,
  aggregateId,
  persons = [],
}) => {
  const named = persons.map(({ person }) => person);
  return (field, index) => ({
    place: [
      "command",
      dedupeKey,
      type,
      aggregateId,
      field,
      ...(index === undefined ? [] : [index]),
    ],
    named,
  });
};

export interface SealedText {
  readonly person: string | null;
  readonly statePerson?: string;
  readonly readPersons?: readonly string[];
}

export interface TextPersonsFunction {
  (sealed: SealedText): string[];
}

/**
 * Everyone a dead letter's or a subscriber failure's error text is sealed under.
 */
export const textPersons: TextPersonsFunction = ({ person, statePerson, readPersons = [] }) => [
  ...(person === null ? [] : [person]),
  ...(statePerson === undefined ? [] : [statePerson]),
  ...readPersons,
];

export interface LetterPlacesFunction {
  (letter: Pick<StoredDeadLetter, "id"> & SealedText): FieldPlaces;
}

/**
 * Of the text of the error a dead letter keeps; those of its payload are its command's.
 */
export const letterPlaces: LetterPlacesFunction = (letter) => {
  const named = textPersons(letter);
  return (field) => ({ place: ["deadLetter", letter.id, field], named });
};

export interface FailurePlacesFunction {
  (failure: Pick<StoredSubscriberFailure, "subscriber" | "eventId"> & SealedText): FieldPlaces;
}

/**
 * Of the text of the error of a subscriber's last failure, by the name the store keeps it under.
 */
export const failurePlaces: FailurePlacesFunction = (failure) => {
  const { subscriber, eventId } = failure;
  const named = textPersons(failure);
  return (field) => ({ place: ["subscriberFailure", subscriber, eventId, field], named });
};

export interface AnswerPlaceFunction {
  (record: Pick<IdempotencyRecord, "key" | "persons">): SealedAt;
}

/**
 * Of a remembered answer, by what the store files it under.
 */
export const answerPlace: AnswerPlaceFunction = ({ key, persons }) => ({
  place: ["answer", key],
  named: persons.map(({ person }) => person),
});

export interface SnapshotPlaceFunction {
  (
    aggregates: Pick<AggregatesRuntime, "storedStream">,
    snapshot: Omit<Snapshot, "state">,
  ): SealedPlace;
}

/**
 * Of a snapshot's state, whom it names included: it is under the database's key, not theirs, so a
 * forgetting reaches it only through the persons the row names.
 */
export const snapshotPlace: SnapshotPlaceFunction = (
  aggregates,
  { aggregateType, aggregateId, version, fingerprint, persons },
) => [
  "snapshot",
  aggregates.storedStream(aggregateType),
  aggregateId,
  version,
  fingerprint,
  ...persons.flatMap((named) => [named.person, named.fingerprint ?? ""]),
];

export interface RowIdentity {
  readonly readModel: string;
  /**
   * Its primary key, as text.
   */
  readonly key: string;
  readonly person: string | null;
}

export interface RowPlacesFunction {
  (row: RowIdentity): FieldPlaces;
}

/**
 * Of a read model's row.
 */
export const rowPlaces: RowPlacesFunction = ({ readModel, key, person }) => {
  const named = person === null ? [] : [person];
  return (field) => ({ place: ["readModel", readModel, key, field], named });
};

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
