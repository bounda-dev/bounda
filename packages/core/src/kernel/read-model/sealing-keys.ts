import type { StoredEvent } from "../../contracts/event.ts";
import { createDisposableKey, type PersonalKey } from "../personal-data/crypto.ts";
import { openedUnder } from "../personal-data/event-store.ts";
import { coverOf, type Forgetting } from "../personal-data/forgettings.ts";
import type { CategoryKey, PersonalKeys } from "../personal-data/wrapped-keys.ts";

// The keys a read model's values are sealed and opened with. A key no store holds any more, or
// never held, is `null` to open with; to seal with, it is a disposable key, so what is written for
// a person without a key is never read.
export interface SealingKeys {
  // The key a value of the person in the category is written under while `event` is projected:
  // the one the event was opened under, so a value read from an event of a key a forgetting kept
  // stays under it; else the one in force; else the latest a forgetting kept. Once a forgetting
  // recorded after the event has forgotten or kept the category, the key in force is one given
  // since, and never it: the value goes under the key that forgetting kept, or a disposable one. A
  // value an event keeps readable in another category would otherwise read again, on a rebuild,
  // under the key the person was given on coming back. A row that names no person is written
  // under a disposable key.
  forWrite(
    person: string | null,
    category: string,
    event: StoredEvent | null,
  ): Promise<PersonalKey>;
  forOpen(person: string, fingerprint: string): Promise<PersonalKey | null>;
  // Whether the person holds a key of the category a forgetting kept.
  kept(person: string, category: string): Promise<boolean>;
  // The category of the person's key of that fingerprint, `null` once it is gone.
  categoryOf(person: string, fingerprint: string): Promise<string | null>;
}

// Thrown by a ring of keys asked for a person it has not fetched: the read model's transaction is
// undone, the keys are fetched outside it, and the work runs again. A key is never read inside a
// read model's transaction, which on a database with a single writer would wait on itself.
export class KeysMissingError extends Error {
  readonly persons: readonly string[];
  constructor(persons: readonly string[]) {
    super("Keys of persons a read model writes or reads were not fetched yet");
    this.name = "KeysMissingError";
    this.persons = persons;
  }
}

// The newest a forgetting kept comes last.
const byRetainedSince = (a: CategoryKey, b: CategoryKey): number =>
  (a.retainedSince ?? "") < (b.retainedSince ?? "") ? -1 : 1;

interface ChosenArgs {
  readonly held: readonly CategoryKey[];
  // The person's, oldest first.
  readonly forgettings: readonly Forgetting[];
  readonly person: string;
  readonly category: string;
  readonly event: StoredEvent | null;
}

const chosen = ({ held, forgettings, person, category, event }: ChosenArgs): PersonalKey | null => {
  const ofCategory = held.filter((key) => key.category === category);
  const fingerprints = new Set(
    event === null
      ? []
      : openedUnder(event)
          .filter((opened) => opened.person === person)
          .map(({ fingerprint }) => fingerprint),
  );
  const opened = ofCategory.find(({ key }) => fingerprints.has(key.fingerprint));
  if (opened !== undefined) return opened.key;
  const kept = ofCategory
    .filter(({ retainedSince }) => retainedSince !== null)
    .sort(byRetainedSince);
  const coveringAfter = (position: number): Forgetting | undefined =>
    forgettings.find(
      (forgetting) => forgetting.position > position && coverOf(forgetting, category) !== null,
    );
  // The first forgetting after the event that covered the category: what it did to the key the
  // person held then is what the value follows.
  const since = event === null ? undefined : coveringAfter(event.position);
  if (since === undefined) {
    return (
      ofCategory.find(({ retainedSince }) => retainedSince === null)?.key ??
      kept.at(-1)?.key ??
      null
    );
  }
  if (coverOf(since, category) === "forgot") return null;
  // What it kept: the key it names. It names none of the category when a reseal has replaced that
  // key, or when the person held none in force and an earlier one's stood: the last kept before
  // the next forgetting to cover the category, whose own is kept from its time on. Never by the
  // forgetting's own time, which is when it was asked for and not when it kept the key.
  const named = since.payload?.fingerprints ?? [];
  const next = coveringAfter(since.position);
  return (
    (
      kept.find(({ key }) => named.includes(key.fingerprint)) ??
      kept
        .filter(({ retainedSince }) => next === undefined || (retainedSince ?? "") < next.timestamp)
        .at(-1)
    )?.key ?? null
  );
};

// What a ring reads of the persons it seals for.
export interface SealingKeySource extends Pick<PersonalKeys, "heldAllOf" | "discarded"> {
  // Each person's forgettings, oldest first; a person never forgotten may be left out.
  forgettingsOf(persons: readonly string[]): Promise<ReadonlyMap<string, readonly Forgetting[]>>;
}

export interface SealingKeyRing extends SealingKeys {
  // Fetches every key of these persons the ring does not hold yet, with those a reseal superseded:
  // a value it has not sealed again yet opens under the old key.
  fetch(persons: Iterable<string>): Promise<void>;
}

export interface CreateSealingKeyRingArgs {
  readonly keys: SealingKeySource;
  // Fetches what it lacks on its own instead of throwing `KeysMissingError`: for reads outside any
  // transaction.
  readonly fetching: boolean;
}

export interface CreateSealingKeyRingFunction {
  (args: CreateSealingKeyRingArgs): SealingKeyRing;
}

// The keys of the persons fetched, for one batch or one query: a key forgotten meanwhile is still
// held until the next, as an event loaded before the forgetting still opens.
export const createSealingKeyRing: CreateSealingKeyRingFunction = ({ keys, fetching }) => {
  const held = new Map<string, readonly CategoryKey[]>();
  const forgotten = new Map<string, readonly Forgetting[]>();
  let disposable: Promise<PersonalKey> | null = null;
  // One key no store keeps per person the ring writes for without a key of their own.
  const discarded = new Map<string, Promise<PersonalKey>>();
  const discardedOf = (person: string): Promise<PersonalKey> => {
    const known = discarded.get(person);
    if (known !== undefined) return known;
    const created = keys.discarded(person);
    discarded.set(person, created);
    return created;
  };
  const fetchForgettings = async (persons: readonly string[]): Promise<void> => {
    if (persons.length === 0) return;
    const theirs = await keys.forgettingsOf(persons);
    for (const person of persons) forgotten.set(person, theirs.get(person) ?? []);
  };
  const fetch = async (persons: Iterable<string>): Promise<void> => {
    const missing = [...new Set(persons)].filter((person) => !held.has(person));
    if (missing.length === 0) return;
    const fetched = await keys.heldAllOf(missing);
    // Read after their keys, so a forgetting that changed the keys read is among them: read
    // before, one committed in between would leave the key given after it as held all along. A
    // ring that fetches on its own reads them when it writes, which a query never does.
    if (!fetching) await fetchForgettings(missing.filter((person) => fetched.has(person)));
    for (const person of missing) held.set(person, fetched.get(person) ?? []);
  };
  const of = async (person: string): Promise<readonly CategoryKey[]> => {
    const known = held.get(person);
    if (known !== undefined) return known;
    if (!fetching) throw new KeysMissingError([person]);
    await fetch([person]);
    return held.get(person) ?? [];
  };
  // What the person holds in force or kept, without the keys a reseal superseded.
  const own = async (person: string): Promise<readonly CategoryKey[]> =>
    (await of(person)).filter(({ key }) => key.successor === undefined);
  return {
    fetch,
    forWrite: async (person, category, event) => {
      if (person === null) {
        disposable ??= createDisposableKey();
        return disposable;
      }
      const theirs = await own(person);
      if (fetching && event !== null && theirs.length > 0 && !forgotten.has(person)) {
        await fetchForgettings([person]);
      }
      return (
        chosen({
          held: theirs,
          forgettings: forgotten.get(person) ?? [],
          person,
          category,
          event,
        }) ?? discardedOf(person)
      );
    },
    forOpen: async (person, fingerprint) =>
      (await of(person)).find(({ key }) => key.fingerprint === fingerprint)?.key ?? null,
    kept: async (person, category) =>
      (await own(person)).some((held) => held.category === category && held.retainedSince !== null),
    categoryOf: async (person, fingerprint) =>
      (await of(person)).find(({ key }) => key.fingerprint === fingerprint)?.category ?? null,
  };
};
