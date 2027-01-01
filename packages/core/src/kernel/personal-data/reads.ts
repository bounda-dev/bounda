import { codePointOrder } from "../../adapter/sql/order.ts";
import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import type { AppendArgs } from "../../adapter/storage/event-store.ts";
import {
  type HeldPersonalKey,
  type KeyedPerson,
  keyedPersonId,
} from "../../adapter/storage/personal-key-store.ts";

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

export interface AsFirstReadFunction {
  (reads: readonly KeyedPerson[]): readonly KeyedPerson[];
}

// Each key once, as in force where any read found it so: what was decided on it then is refused once
// a forgetting kept it, though another read of the work came after that.
export const asFirstRead: AsFirstReadFunction = (reads) => {
  const inForceLast = [
    ...reads.filter(({ retained }) => retained === true),
    ...reads.filter(({ retained }) => retained !== true),
  ];
  return [...new Map(inForceLast.map((held) => [keyedPersonId(held), held])).values()];
};

export interface RefuseForgottenSinceFunction {
  (args: {
    readonly keys: {
      find(
        person: string,
        fingerprint: string,
      ): Promise<Pick<HeldPersonalKey, "retainedSince"> | null>;
    };
    readonly reads: readonly KeyedPerson[];
    // The stream what was decided on them is for.
    readonly of: Pick<AppendArgs, "aggregateType" | "aggregateId" | "expectedVersion">;
  }): Promise<void>;
}

// Throws `ForgottenSinceLoadError` for a person whose key read is gone, or kept by a forgetting
// since it was read in force, as an append that names them does.
export const refuseForgottenSince: RefuseForgottenSinceFunction = async ({ keys, reads, of }) => {
  for (const { person, fingerprint, retained } of reads) {
    if (fingerprint === null) continue;
    const found = await keys.find(person, fingerprint);
    if (found === null || (found.retainedSince !== null && retained !== true)) {
      throw new ForgottenSinceLoadError(of, person);
    }
  }
};
