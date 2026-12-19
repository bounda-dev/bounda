import type { StoredEvent } from "../../contracts/event.ts";
import { createDisposableKey, type PersonalKey } from "../personal-data/crypto.ts";
import { keysHolding, openedUnder } from "../personal-data/event-store.ts";
import {
  coverOf,
  type Forgetting,
  firstCovering,
  keptUnder,
  namedBy,
  onlyKept,
} from "../personal-data/forgettings.ts";
import type { CategoryKey, PersonalKeys } from "../personal-data/wrapped-keys.ts";

// The keys a read model's values are sealed and opened with. A key no store holds any more, or
// never held, is `null` to open with; to seal with, it is a disposable key, so what is written for
// a person without a key is never read.
export interface SealingKeys {
  // The key a value of the person in the category is written under while `event` is projected:
  // the one the event was opened under, so a value read from an event of a key a forgetting kept
  // stays under it. Opened under several of the category, as when a field moved to it already kept,
  // it is the one of the fields that hold `value`, or a kept one when those are under several or
  // none is, as for a value a projection made or a caller that names none. Else what the first forgetting recorded after the event to cover the category
  // left of it, the key it kept or a disposable one, and never a key given since, under which a
  // rebuild would show again what an event keeps readable in another category; else the one in
  // force; else the latest a forgetting kept. A row that names no person is written under a
  // disposable key.
  forWrite(
    person: string | null,
    category: string,
    event: StoredEvent | null,
    value?: unknown,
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

interface Kept extends CategoryKey {
  readonly retainedSince: string;
}

const isKept = (key: CategoryKey): key is Kept => key.retainedSince !== null;

// Whether no reseal has superseded it.
const inPlace = ({ key }: CategoryKey): boolean => key.successor === undefined;

// The newest a forgetting kept comes last.
const byRetainedSince = (a: Kept, b: Kept): number => (a.retainedSince < b.retainedSince ? -1 : 1);

// The key of the event a value of the category goes under, `undefined` when it opened under none.
const openedFor = (
  ofCategory: readonly CategoryKey[],
  person: string,
  event: StoredEvent,
  value: unknown,
): CategoryKey | undefined => {
  const fingerprints = new Set(
    openedUnder(event)
      .filter((opened) => opened.person === person)
      .map(({ fingerprint }) => fingerprint),
  );
  const opened = ofCategory.filter(({ key }) => fingerprints.has(key.fingerprint));
  if (opened.length < 2) return opened[0];
  const holding = keysHolding({ event, person, value });
  const told = opened.filter(({ key }) => holding.has(key.fingerprint));
  const among = told.length > 0 ? told : opened;
  return among.filter(isKept).sort(byRetainedSince)[0] ?? among[0];
};

interface ChosenArgs {
  readonly held: readonly CategoryKey[];
  // The person's, oldest first.
  readonly forgettings: readonly Forgetting[];
  // By the fingerprint of a key kept that no forgetting names, those of the keys a reseal replaced
  // by it, once fetched.
  readonly replaced: ReadonlyMap<string, readonly string[]>;
  readonly person: string;
  readonly category: string;
  readonly event: StoredEvent | null;
  readonly value: unknown;
}

// `unnamed` when it takes what a kept key of the category replaced, not fetched yet.
const chosen = ({
  held,
  forgettings,
  replaced,
  person,
  category,
  event,
  value,
}: ChosenArgs): PersonalKey | "unnamed" | null => {
  const ofCategory = held.filter((key) => key.category === category);
  const opened = event === null ? undefined : openedFor(ofCategory, person, event, value);
  if (opened !== undefined) return opened.key;
  const kept = ofCategory.filter(isKept).sort(byRetainedSince);
  // The first forgetting after the event that covered the category: what it did to the key the
  // person held then is what the value follows.
  const since = event === null ? null : firstCovering(forgettings, category, event.position);
  if (since === null) {
    return (
      ofCategory.find(({ retainedSince }) => retainedSince === null)?.key ??
      kept.at(-1)?.key ??
      null
    );
  }
  if (since.cover === "forgot") return null;
  const of = { forgettings, category, by: since.forgetting };
  const only = onlyKept({ ...of, kept });
  if (only !== null) return only.key;
  const named = namedBy(forgettings);
  if (kept.some(({ key: { fingerprint: own } }) => !named.has(own) && !replaced.has(own))) {
    return "unnamed";
  }
  return keptUnder({
    ...of,
    kept: kept.map((one) => ({
      ...one,
      names: [one.key.fingerprint, ...(replaced.get(one.key.fingerprint) ?? [])],
    })),
  });
};

// What a ring reads of the persons it seals for.
export interface SealingKeySource
  extends Pick<PersonalKeys, "heldAllOf" | "discarded" | "predecessors"> {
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
  const replaced = new Map<string, readonly string[]>();
  // The categories a value was written in that took what a kept key replaced.
  const unnamed = new Set<string>();
  // The persons and categories `fetchReplaced` has answered for.
  const answered = new Set<string>();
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
  // Asked of the store a key at a time, so only for the categories that took it: most values go
  // under the key their event opened under. For every person held at once, so the batch that lacks
  // one person's runs again once, not once for each.
  const fetchReplaced = async (): Promise<void> => {
    const asked = [...forgotten.keys()].flatMap((person) =>
      [...unnamed].map((category) => JSON.stringify([person, category])),
    );
    const missing = [...forgotten].flatMap(([person, forgettings]) => {
      const named = namedBy(forgettings);
      const theirs = (held.get(person) ?? []).filter(isKept).filter(inPlace);
      return [...unnamed].flatMap((category) => {
        const kept = theirs.filter((one) => one.category === category);
        // Whichever kept the category, the first leaves the most to tell apart.
        const by = forgettings.find((one) => coverOf(one, category) === "retained");
        if (by === undefined || onlyKept({ forgettings, category, by, kept }) !== null) return [];
        return kept
          .map(({ key }) => key.fingerprint)
          .filter((fingerprint) => !named.has(fingerprint) && !replaced.has(fingerprint))
          .map((fingerprint) => ({ person, fingerprint }));
      });
    });
    await Promise.all(
      missing.map(async ({ person, fingerprint }) => {
        replaced.set(fingerprint, await keys.predecessors(person, [fingerprint]));
      }),
    );
    for (const id of asked) answered.add(id);
  };
  const fetch = async (persons: Iterable<string>): Promise<void> => {
    const missing = [...new Set(persons)].filter((person) => !held.has(person));
    if (missing.length === 0) return fetchReplaced();
    const fetched = await keys.heldAllOf(missing);
    // Read after their keys, so a forgetting that changed the keys read is among them: read
    // before, one committed in between would leave the key given after it as held all along. A
    // ring that fetches on its own reads them when it writes, which a query never does.
    if (!fetching) await fetchForgettings(missing.filter((person) => fetched.has(person)));
    for (const person of missing) held.set(person, fetched.get(person) ?? []);
    if (!fetching) await fetchReplaced();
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
    (await of(person)).filter(inPlace);
  const forWrite: SealingKeys["forWrite"] = async (person, category, event, value) => {
    if (person === null) {
      disposable ??= createDisposableKey();
      return disposable;
    }
    const theirs = await own(person);
    if (fetching && event !== null && theirs.length > 0 && !forgotten.has(person)) {
      await fetchForgettings([person]);
    }
    const key = chosen({
      held: theirs,
      forgettings: forgotten.get(person) ?? [],
      replaced,
      person,
      category,
      event,
      value,
    });
    if (key !== "unnamed") return key ?? discardedOf(person);
    // Asking again would answer the same, and whoever runs the work again would never end.
    if (answered.has(JSON.stringify([person, category]))) {
      throw new Error(
        `What the keys kept of a person's category "${category}" replaced was fetched, and does not tell which key a value goes under`,
      );
    }
    unnamed.add(category);
    if (!fetching) throw new KeysMissingError([person]);
    await fetchReplaced();
    return forWrite(person, category, event, value);
  };
  return {
    fetch,
    forWrite,
    forOpen: async (person, fingerprint) =>
      (await of(person)).find(({ key }) => key.fingerprint === fingerprint)?.key ?? null,
    kept: async (person, category) =>
      (await own(person)).some((held) => held.category === category && held.retainedSince !== null),
    categoryOf: async (person, fingerprint) =>
      (await of(person)).find(({ key }) => key.fingerprint === fingerprint)?.category ?? null,
  };
};
