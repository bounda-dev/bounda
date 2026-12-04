import type { StoredDeadLetter } from "../storage/dead-letter-store.ts";
import type { SealedValue } from "../storage/personal-key-store.ts";
import { codePointOrder } from "./order.ts";

export interface ByFirstFailureFunction {
  (a: StoredDeadLetter, b: StoredDeadLetter): number;
}

/**
 * The order of `DeadLetterStore.list` and `DeadLetterStore.forget`: `firstFailedAt`, then `id` by
 * code point. For a store whose engine hands rows back unordered, as `RETURNING` does.
 */
export const byFirstFailure: ByFirstFailureFunction = (a, b) =>
  codePointOrder(a.firstFailedAt, b.firstFailedAt) || codePointOrder(a.id, b.id);

export interface EncodeErrorTextFunction {
  (text: string | SealedValue): string;
}

/**
 * A dead letter's `errorMessage` or `errorStack` as a text column keeps it: as JSON, so text in the
 * clear and a sealed envelope never read alike. `decodeErrorText` reads it back.
 */
export const encodeErrorText: EncodeErrorTextFunction = (text) => JSON.stringify(text);

export interface DecodeErrorTextFunction {
  (column: unknown): string | SealedValue;
}

export const decodeErrorText: DecodeErrorTextFunction = (column) =>
  JSON.parse(String(column)) as string | SealedValue;

export interface DecodeReadPersonsFunction {
  (column: unknown): { readonly readPersons?: readonly string[] };
}

/**
 * The `read_persons` of a dead letter or a subscriber failure, a JSON array, as its text or as a
 * driver hands `jsonb` back, parsed: absent when it names nobody.
 */
export const decodeReadPersons: DecodeReadPersonsFunction = (column) => {
  const persons = (typeof column === "string" ? JSON.parse(column) : column) as readonly string[];
  return persons.length === 0 ? {} : { readPersons: persons };
};

export interface ResolvedAtOfEarlierLettersFunction {
  (table: string): string;
}

/**
 * For a table that has just gained `resolved_at`: when a letter left `failed` was not kept, so it
 * takes its last failure, the latest time known before then, and the retention never keeps it
 * past its term.
 */
export const resolvedAtOfEarlierLetters: ResolvedAtOfEarlierLettersFunction = (table) =>
  `UPDATE ${table} SET "resolved_at" = "last_failed_at" WHERE "status" <> 'failed'`;

export interface InstancesOfEarlierLettersArgs {
  /**
   * Both already quoted.
   */
  readonly deadLetters: string;
  readonly events: string;
  /**
   * The engine's expression for the `letterId` in an event row's `"payload"`.
   */
  readonly letterId: string;
}

export interface InstancesOfEarlierLettersFunction {
  (args: InstancesOfEarlierLettersArgs): string;
}

/**
 * For a table that has just gained `instance_id`: each process letter takes the instance its
 * process recorded failing in, the stream of the `ProcessFailed` that names the letter.
 */
export const instancesOfEarlierLetters: InstancesOfEarlierLettersFunction = ({
  deadLetters,
  events,
  letterId,
}) =>
  `UPDATE ${deadLetters} SET "instance_id" = "failed"."aggregate_id" FROM (SELECT ${letterId} AS "letter_id", "aggregate_type", "aggregate_id" FROM ${events} WHERE "type" = 'ProcessFailed' AND substr("aggregate_type", 1, 8) = 'process:') AS "failed" WHERE ${deadLetters}."id" = "failed"."letter_id" AND "failed"."aggregate_type" = 'process:' || ${deadLetters}."handler" AND ${deadLetters}."kind" = 'process' AND ${deadLetters}."instance_id" IS NULL`;
