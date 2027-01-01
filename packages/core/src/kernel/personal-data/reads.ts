import { codePointOrder } from "../../adapter/sql/order.ts";
import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import type { AppendArgs } from "../../adapter/storage/event-store.ts";
import {
  type KeyedPerson,
  keyedPersonId,
  type PersonalKeyStore,
} from "../../adapter/storage/personal-key-store.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";

// What the failed run read, by the error it failed with: the error is what reaches whoever files
// its dead letter, after the unit of work that read is gone.
const readsByError = new WeakMap<object, KeyedPerson[]>();

export interface NoteReadsFunction {
  (error: Error, reads: readonly KeyedPerson[]): void;
}

/**
 * Remembers that the run that threw `error` read each person's data under the key named, adding
 * to what was noted for it before.
 */
export const noteReads: NoteReadsFunction = (error, reads) => {
  const noted = readsByError.get(error);
  if (noted === undefined) readsByError.set(error, [...reads]);
  else noted.push(...reads);
};

export interface ReadUnderArgs {
  readonly person: string;
  readonly error: unknown;
  /**
   * What the work read besides what its unit noted, as the event it ran on.
   */
  readonly also?: readonly KeyedPerson[];
}

export interface ReadUnderFunction {
  (args: ReadUnderArgs): readonly KeyedPerson[];
}

/**
 * The keys the failed work read the person's data under, each once, as it read them: kept past a
 * forgetting, `retained`, or in force.
 */
export const readUnder: ReadUnderFunction = ({ person, error, also = [] }) => {
  const noted = readsByError.get(Object(error)) ?? [];
  const reads = new Map<string, KeyedPerson>();
  for (const read of [...noted, ...also]) {
    if (read.person === person && read.fingerprint !== null) reads.set(keyedPersonId(read), read);
  }
  return [...reads.values()];
};

export interface ReadersOfFunction {
  (error: unknown, also: readonly KeyedPerson[]): readonly string[];
}

/**
 * Everyone the failed work read data of under a key, what its unit noted on `error` and `also`,
 * each once, in code point order.
 */
export const readersOf: ReadersOfFunction = (error, also) =>
  [
    ...new Set(
      [...(readsByError.get(Object(error)) ?? []), ...also]
        .filter(({ fingerprint }) => fingerprint !== null)
        .map(({ person }) => person),
    ),
  ].sort(codePointOrder);

export interface ForgottenSinceFunction {
  (args: {
    readonly keys: Pick<PersonalKeyStore, "listMany">;
    readonly reads: readonly KeyedPerson[];
  }): Promise<string | undefined>;
}

// A person whose key read is gone, or kept by a forgetting since any read found it in force. A key
// a reseal replaced meanwhile still stands for the one that took its place.
export const forgottenSince: ForgottenSinceFunction = async ({ keys, reads }) => {
  const keyed = reads.filter(({ fingerprint }) => fingerprint !== null);
  if (keyed.length === 0) return undefined;
  const held = new Map(
    [...(await keys.listMany([...new Set(keyed.map(({ person }) => person))]))].flatMap(
      ([person, listed]) =>
        listed.map(({ key: { fingerprint }, retainedSince }): [string, boolean] => [
          keyedPersonId({ person, fingerprint }),
          retainedSince !== null,
        ]),
    ),
  );
  return keyed.find((read) => {
    const kept = held.get(keyedPersonId(read));
    return kept === undefined || (kept && read.retained !== true);
  })?.person;
};

export interface RefuseForgottenSinceFunction {
  (args: {
    readonly keys: Pick<PersonalKeyStore, "listMany">;
    readonly reads: readonly KeyedPerson[];
    // The stream what was decided on them is for, the one their forgetting is told in when none is.
    readonly of?: Pick<AppendArgs, "aggregateType" | "aggregateId" | "expectedVersion"> | undefined;
  }): Promise<void>;
}

// Throws `ForgottenSinceLoadError` for whom `forgottenSince` names, as an append that names them
// does.
export const refuseForgottenSince: RefuseForgottenSinceFunction = async ({ keys, reads, of }) => {
  const person = await forgottenSince({ keys, reads });
  if (person === undefined) return;
  throw new ForgottenSinceLoadError(
    of ?? { aggregateType: BOUNDA_AGGREGATE, aggregateId: person, expectedVersion: 0 },
    person,
  );
};
