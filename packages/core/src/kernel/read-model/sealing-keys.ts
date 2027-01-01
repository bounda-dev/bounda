import type { StoredEvent } from "../../contracts/event.ts";
import { createDisposableKey, heldFingerprint, type PersonalKey } from "../personal-data/crypto.ts";
import { keysHolding, openedUnder } from "../personal-data/event-store.ts";
import {
  coverOf,
  type Forgetting,
  firstCovering,
  keeperOf,
  keptUnder,
  namedBy,
  onlyKept,
} from "../personal-data/forgettings.ts";
import type { CategoryKey, PersonalKeys } from "../personal-data/wrapped-keys.ts";

export type ReadKey = Pick<PersonalKey, "fingerprint" | "retained" | "successor">;

// The key a value of a row was read under.
export interface ReadUnder {
  readonly key: ReadKey;
}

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
  // The key a kept value read in one category is written under in another: what the forgetting that
  // kept it did to that category, as `forWrite` gives a value of an event from just before it.
  forCopy(person: string, category: string, copied: ReadUnder): Promise<PersonalKey>;
  // The key in place of those kept ones, as a reseal may have superseded them: the one kept first,
  // whose retention ends first, so nothing outlives what it derives from.
  inPlaceOf(person: string, reads: readonly ReadUnder[]): Promise<PersonalKey>;
  forOpen(person: string, fingerprint: string): Promise<PersonalKey | null>;
  // Whether the person holds a key of the category a forgetting kept.
  kept(person: string, category: string): Promise<boolean>;
  // The category of the person's key of that fingerprint, `null` once it is gone.
  categoryOf(person: string, fingerprint: string): Promise<string | null>;
  // As `SealingKeySource` tells it.
  readonly keptAsMuch: (from: string, into: string) => Promise<boolean>;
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

// The keys read as in force that one of the forgettings, read after them, kept.
const keptSinceRead = (
  held: readonly CategoryKey[],
  forgettings: readonly Forgetting[],
): readonly string[] =>
  held
    .filter((one) => !isKept(one) && inPlace(one))
    .filter(({ category, key }) =>
      forgettings.some(
        (one) =>
          coverOf(one, category) === "retained" &&
          one.payload?.fingerprints?.includes(key.fingerprint) === true,
      ),
    )
    .map(({ key }) => key.fingerprint);

// The key of the event a value of the category goes under, `undefined` when it opened under none.
const openedFor = (
  ofCategory: readonly CategoryKey[],
  person: string,
  event: StoredEvent,
  value: unknown,
): CategoryKey | undefined => {
  const fingerprints = new Set(openedUnder(event).map(({ fingerprint }) => fingerprint));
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
  readonly category: string;
  // Where the value stands among them, what comes after it deciding; `null` for one of no event.
  readonly position: number | null;
}

// `unnamed` when it takes what a kept key of the category replaced, not fetched yet.
const chosen = ({
  held,
  forgettings,
  replaced,
  category,
  position,
}: ChosenArgs): PersonalKey | "unnamed" | null => {
  const ofCategory = held.filter((key) => key.category === category);
  const kept = ofCategory.filter(isKept).sort(byRetainedSince);
  // The first forgetting after the event that covered the category: what it did to the key the
  // person held then is what the value follows.
  const since = position === null ? null : firstCovering(forgettings, category, position);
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
  // Whether what a category holds would be kept as much in another, as the database accepted them.
  keptAsMuch(): Promise<KeptAsMuchFunction>;
}

export interface KeptAsMuchFunction {
  (from: string, into: string): boolean;
}

export interface SealingKeyRing extends SealingKeys {
  // Fetches every key of these persons the ring does not hold yet, with those a reseal superseded:
  // a value it has not sealed again yet opens under the old key.
  fetch(persons: Iterable<string>): Promise<void>;
  // Fetches what `keptAsMuch` answers by.
  fetchKeeping(): Promise<void>;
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
  let keeping: KeptAsMuchFunction | null = null;
  const fetchKeeping = async (): Promise<void> => {
    keeping ??= await keys.keptAsMuch();
  };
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
  // Each person's keys, with the forgettings read after them, so one that changed the keys read is
  // among them: read before, one committed in between would leave the key given after it as held all
  // along. One that kept a key read as in force has them read again, or what it kept would be taken
  // for gone; `seen` holds the keys that already did, so it ends whatever the store answers. A ring
  // that fetches on its own reads the forgettings when it writes, which a query never does.
  const readHeld = async (
    persons: readonly string[],
    seen: readonly string[] = [],
  ): Promise<ReadonlyMap<string, readonly CategoryKey[]>> => {
    const fetched = await keys.heldAllOf(persons);
    const theirs = new Map(persons.map((person) => [person, fetched.get(person) ?? []]));
    if (fetching) return theirs;
    await fetchForgettings(persons.filter((person) => fetched.has(person)));
    const stale = [...theirs].flatMap(([person, held]) =>
      keptSinceRead(held, forgotten.get(person) ?? [])
        .filter((fingerprint) => !seen.includes(fingerprint))
        .map((fingerprint) => ({ person, fingerprint })),
    );
    if (stale.length === 0) return theirs;
    const again = await readHeld(
      [...new Set(stale.map(({ person }) => person))],
      [...seen, ...stale.map(({ fingerprint }) => fingerprint)],
    );
    return new Map([...theirs, ...again]);
  };
  const fetch = async (persons: Iterable<string>): Promise<void> => {
    const missing = [...new Set(persons)].filter((person) => !held.has(person));
    if (missing.length === 0) return fetchReplaced();
    for (const [person, theirs] of await readHeld(missing)) held.set(person, theirs);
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
  // Those of a person whose keys are held.
  const forgettingsOf = async (person: string): Promise<readonly Forgetting[]> => {
    if (fetching && !forgotten.has(person)) await fetchForgettings([person]);
    return forgotten.get(person) ?? [];
  };
  // Fetches what the person's kept keys of the category replaced, and asks again.
  const onceNamed = async <T>(
    person: string,
    category: string,
    ask: () => Promise<T>,
  ): Promise<T> => {
    // Asking again would answer the same, and whoever runs the work again would never end.
    if (answered.has(JSON.stringify([person, category]))) {
      throw new Error(
        `What the keys kept of a person's category "${category}" replaced was fetched, and does not tell which key a value goes under`,
      );
    }
    unnamed.add(category);
    if (!fetching) throw new KeysMissingError([person]);
    await fetchReplaced();
    return ask();
  };
  const forWrite: SealingKeys["forWrite"] = async (person, category, event, value) => {
    if (person === null) {
      disposable ??= createDisposableKey();
      return disposable;
    }
    const theirs = await own(person);
    const ofCategory = theirs.filter((key) => key.category === category);
    const opened = event === null ? undefined : openedFor(ofCategory, person, event, value);
    if (opened !== undefined) return opened.key;
    const key = chosen({
      held: theirs,
      forgettings: event === null || theirs.length === 0 ? [] : await forgettingsOf(person),
      replaced,
      category,
      position: event?.position ?? null,
    });
    if (key !== "unnamed") return key ?? discardedOf(person);
    return onceNamed(person, category, () => forWrite(person, category, event, value));
  };
  // The person's kept keys in place of those read, the first kept first.
  const keptOf = async (person: string, reads: readonly ReadUnder[]): Promise<readonly Kept[]> => {
    const fingerprints = new Set(reads.map(({ key }) => heldFingerprint(key)));
    return (await own(person))
      .filter(isKept)
      .filter(({ key }) => fingerprints.has(key.fingerprint))
      .sort(byRetainedSince);
  };
  const forCopy: SealingKeys["forCopy"] = async (person, category, copied) => {
    const [source] = await keptOf(person, [copied]);
    if (source === undefined) return discardedOf(person);
    const forgettings = await forgettingsOf(person);
    const { fingerprint } = source.key;
    if (
      forgettings.some((one) => coverOf(one, source.category) === "retained") &&
      !namedBy(forgettings).has(fingerprint) &&
      !replaced.has(fingerprint)
    ) {
      return onceNamed(person, source.category, () => forCopy(person, category, copied));
    }
    // None for what moved to the category already kept: the first to cover the category written
    // decides then, so it is in force only where none ever covered it.
    const keeper = keeperOf({
      forgettings,
      category: source.category,
      names: [fingerprint, ...(replaced.get(fingerprint) ?? [])],
      retainedSince: source.retainedSince,
    });
    const key = chosen({
      held: await own(person),
      forgettings,
      replaced,
      category,
      position: (keeper?.position ?? 1) - 1,
    });
    if (key !== "unnamed") return key ?? discardedOf(person);
    return onceNamed(person, category, () => forCopy(person, category, copied));
  };
  return {
    fetch,
    fetchKeeping,
    keptAsMuch: async (from, into) => {
      if (fetching) await fetchKeeping();
      if (keeping === null) throw new Error("What each category keeps was not fetched yet");
      return keeping(from, into);
    },
    forWrite,
    forCopy,
    inPlaceOf: async (person, reads) =>
      (await keptOf(person, reads))[0]?.key ?? discardedOf(person),
    forOpen: async (person, fingerprint) =>
      (await of(person)).find(({ key }) => key.fingerprint === fingerprint)?.key ?? null,
    kept: async (person, category) =>
      (await own(person)).some((held) => held.category === category && held.retainedSince !== null),
    categoryOf: async (person, fingerprint) =>
      (await of(person)).find(({ key }) => key.fingerprint === fingerprint)?.category ?? null,
  };
};
