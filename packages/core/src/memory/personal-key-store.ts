import { codePointOrder } from "../adapter/sql/order.ts";
import type { KeyRead } from "../adapter/storage/append-checks.ts";
import type { EndedMove } from "../adapter/storage/ended-moves.ts";
import type { Hold } from "../adapter/storage/hold.ts";
import { isReleasedBy } from "../adapter/storage/hold.ts";
import type { KeyOrigin } from "../adapter/storage/key-origins.ts";
import { pageByKey } from "../adapter/storage/person-page.ts";
import {
  type DueKey,
  type HeldPersonalKey,
  type KeyedPerson,
  keyedPersonId,
  type PersonalKeyStore,
  type StoredPersonalKey,
} from "../adapter/storage/personal-key-store.ts";
import { createStoreEntries, type WithEntries } from "./entries.ts";
import { earliestHoldEnd } from "./holds.ts";

/**
 * What the ids of superseded keys start with among the store's entries, which name the keys
 * themselves as `keyedPersonId` does.
 */
export const SUPERSEDED_ENTRY = "superseded:";

export interface KeptPersonalKeyStore extends WithEntries<PersonalKeyStore, string> {
  /**
   * The keys in force or retained, as an inspection lists them.
   */
  keyRows(): readonly Readonly<Record<string, unknown>>[];
  /**
   * The superseded keys, as an inspection lists them.
   */
  supersededRows(): readonly Readonly<Record<string, unknown>>[];
  /**
   * The catalogue of categories, as an inspection lists it.
   */
  categoryRows(): readonly Readonly<Record<string, unknown>>[];
  /**
   * Takes back one add of a key of the category: what a transaction puts back for each add when it
   * fails. The category leaves the catalogue once no add of it is left, as a rolled-back insert
   * leaves a database's.
   */
  unrecord(category: string): void;
  /**
   * Whether the person holds the key of that fingerprint in force, always for a `null` one,
   * answered at once: the memory snapshot store checks it in the same step as it writes, so no
   * forget runs between the two.
   */
  holds(held: KeyedPerson): boolean;
  /**
   * The key of that fingerprint as the person holds it, answered at once for the same reason.
   */
  keyOf(person: string, fingerprint: string): KeyRead | null;
}

export interface CreateKeptPersonalKeyStoreArgs {
  /**
   * Whether the category is restricted for the person, or they are as a whole: the sweeps leave
   * such a key alone.
   */
  readonly restricted: (person: string, category: string) => boolean;
  /**
   * The person's last activity recorded since their last forgetting as a whole, which a new key
   * starts from; `null` without one.
   */
  readonly lastActiveAt: (person: string) => string | null;
}

export interface CreateKeptPersonalKeyStoreFunction {
  (args: CreateKeptPersonalKeyStoreArgs): KeptPersonalKeyStore;
}

interface KeptPersonalKey extends StoredPersonalKey {
  readonly person: string;
  readonly category: string;
  readonly hold: Hold | null;
  readonly lastActiveAt: string | null;
  readonly retainedSince: string | null;
  readonly dueHold: Hold | null;
  readonly endedMoves?: readonly EndedMove[];
  readonly origins?: readonly KeyOrigin[];
}

// A key a reseal superseded, `key` and `kid` `null` once destroyed.
interface KeptSupersededKey {
  readonly person: string;
  readonly fingerprint: string;
  readonly successor: string;
  readonly key: string | null;
  readonly kid: string | null;
  readonly supersededAt: string;
}

const stored = ({ key, fingerprint, kid }: KeptPersonalKey): StoredPersonalKey => ({
  key,
  fingerprint,
  kid,
});

const held = (kept: KeptPersonalKey): HeldPersonalKey => ({
  category: kept.category,
  key: stored(kept),
  retainedSince: kept.retainedSince,
  lastActiveAt: kept.lastActiveAt,
  ...(kept.endedMoves === undefined ? {} : { endedMoves: kept.endedMoves }),
  ...(kept.origins === undefined || kept.origins.length === 0 ? {} : { origins: kept.origins }),
});

// Found under the fingerprint read, so only its text can have changed since.
const isHeldBy = (
  kept: KeptPersonalKey | undefined,
  from: StoredPersonalKey,
): kept is KeptPersonalKey => kept?.key === from.key;

// Entries are named as `keyedPersonId` names a person under a key.
const idOf = (person: string, fingerprint: string): string =>
  keyedPersonId({ person, fingerprint });

interface ActiveKey extends KeptPersonalKey {
  readonly lastActiveAt: string;
}

interface RetainedKey extends ActiveKey {
  readonly retainedSince: string;
}

const isActive = (kept: KeptPersonalKey): kept is ActiveKey => kept.lastActiveAt !== null;

// `retain` keeps the last activity a forgetting found with the key, so a retained key has one.
const isRetained = (kept: KeptPersonalKey): kept is RetainedKey => kept.retainedSince !== null;

const dueKeyOf = (kept: ActiveKey): DueKey => ({
  person: kept.person,
  category: kept.category,
  fingerprint: kept.fingerprint,
  lastActiveAt: kept.lastActiveAt,
  retainedSince: kept.retainedSince,
  hold: kept.dueHold,
});

// By code point, as SQL orders text. Each order below compares through it, so it meets equal texts
// too.
const precedes = (a: string, b: string): boolean => codePointOrder(a, b) < 0;

const sortedBy =
  <Item>(first: (a: Item, b: Item) => boolean) =>
  (a: Item, b: Item): number =>
    first(a, b) ? -1 : 1;

// Persons, then fingerprints, are unique together.
const personFirst = (a: KeptPersonalKey, b: KeptPersonalKey): boolean =>
  precedes(a.person, b.person) || (a.person === b.person && precedes(a.fingerprint, b.fingerprint));

const byPerson = sortedBy(personFirst);

export const createKeptPersonalKeyStore: CreateKeptPersonalKeyStoreFunction = ({
  restricted,
  lastActiveAt: lastActiveOf,
}) => {
  const keys = new Map<string, KeptPersonalKey>();
  const superseded = new Map<string, KeptSupersededKey>();
  // Every add of a key of the category so far, which a failed transaction takes back.
  const recorded = new Map<string, number>();
  const supersededBy = (person: string, fingerprint: string): KeptSupersededKey[] =>
    [...superseded.values()].filter(
      (old) => old.person === person && old.successor === fingerprint,
    );
  // The superseded keys not destroyed yet, as `find` hands them out: read with the key in their
  // place.
  const supersededHeld = (person: string): HeldPersonalKey[] =>
    of(person).flatMap((successor) =>
      supersededBy(person, successor.fingerprint).flatMap(({ key, fingerprint, kid }) =>
        key === null
          ? []
          : [
              {
                ...held(successor),
                key: { key, fingerprint, kid },
                successor: successor.fingerprint,
              },
            ],
      ),
    );
  const keyEntries = createStoreEntries(keys, (id: string) => id);
  const supersededEntries = createStoreEntries(superseded, (id: string) => id);
  const entriesOf = (id: string) =>
    id.startsWith(SUPERSEDED_ENTRY)
      ? { entries: supersededEntries, at: id.slice(SUPERSEDED_ENTRY.length) }
      : { entries: keyEntries, at: id };
  const of = (person: string): KeptPersonalKey[] =>
    [...keys.values()].filter((kept) => kept.person === person);
  const inForce = (person: string, category: string): KeptPersonalKey | undefined =>
    of(person).find((kept) => kept.category === category && kept.retainedSince === null);
  const update = (kept: KeptPersonalKey, change: Partial<KeptPersonalKey>): void => {
    keys.set(idOf(kept.person, kept.fingerprint), { ...kept, ...change });
  };
  const due = (category: string, releasedBy: Date | undefined): ActiveKey[] =>
    [...keys.values()]
      .filter(isActive)
      .filter(
        (kept) =>
          kept.category === category &&
          !restricted(kept.person, kept.category) &&
          isReleasedBy(kept.dueHold, releasedBy),
      );
  const retainedOutside = (except: readonly string[]): RetainedKey[] =>
    [...keys.values()]
      .filter(isRetained)
      .filter((kept) => !except.includes(kept.category) && !restricted(kept.person, kept.category));
  return {
    holds: ({ person, fingerprint }) =>
      fingerprint === null || keys.get(idOf(person, fingerprint))?.retainedSince === null,
    keyOf: (person, fingerprint) => {
      const kept = keys.get(idOf(person, fingerprint));
      if (kept === undefined) return null;
      return { state: kept.retainedSince === null ? "held" : "retained", category: kept.category };
    },
    store: {
      get: async (person, category) => {
        const kept = inForce(person, category);
        return kept === undefined ? null : stored(kept);
      },
      find: async (person, fingerprint) => {
        const kept = keys.get(idOf(person, fingerprint));
        if (kept !== undefined) return held(kept);
        return supersededHeld(person).find(({ key }) => key.fingerprint === fingerprint) ?? null;
      },
      list: async (person) => of(person).sort(byPerson).map(held),
      listMany: async (persons) =>
        new Map(
          [...new Set(persons)].flatMap((person) => {
            const listed = [...of(person).sort(byPerson).map(held), ...supersededHeld(person)];
            return listed.length === 0 ? [] : [[person, listed] as const];
          }),
        ),
      persons: async (page) =>
        pageByKey(
          [...new Set([...keys.values()].map(({ person }) => person))],
          (person) => person,
          page,
        ),
      add: async (person, category, key) => {
        recorded.set(category, (recorded.get(category) ?? 0) + 1);
        const existing = inForce(person, category);
        if (existing !== undefined) return stored(existing);
        const kept: KeptPersonalKey = {
          person,
          category,
          key: key.key,
          fingerprint: key.fingerprint,
          kid: key.kid,
          hold: null,
          lastActiveAt: lastActiveOf(person),
          retainedSince: null,
          dueHold: null,
        };
        keys.set(idOf(person, key.fingerprint), kept);
        return stored(kept);
      },
      kids: async () => [
        ...new Set([
          ...[...keys.values()].map(({ kid }) => kid),
          ...[...superseded.values()].filter(({ key }) => key !== null).map(({ kid }) => kid),
        ]),
      ],
      categories: async () =>
        [...new Set([...keys.values()].map(({ category }) => category))].sort(codePointOrder),
      recordedCategories: async () => [...recorded.keys()].sort(codePointOrder),
      recordCategories: async (named) => {
        for (const category of named) recorded.set(category, (recorded.get(category) ?? 0) + 1);
      },
      clear: async () => {
        const removed = keys.size;
        keys.clear();
        superseded.clear();
        return removed;
      },
      remove: async (person, fingerprint) => {
        for (const old of supersededBy(person, fingerprint)) {
          superseded.delete(idOf(person, old.fingerprint));
        }
        return keys.delete(idOf(person, fingerprint));
      },
      retain: async (person, fingerprint, { since, lastActiveAt }) => {
        const kept = keys.get(idOf(person, fingerprint));
        if (kept === undefined || kept.retainedSince !== null) return false;
        update(kept, { retainedSince: since, lastActiveAt, dueHold: null });
        return true;
      },
      keep: async (person, category, key, { since, lastActiveAt }) => {
        if (keys.has(idOf(person, key.fingerprint))) {
          throw new Error(`A key "${key.fingerprint}" of the person is stored already`);
        }
        recorded.set(category, (recorded.get(category) ?? 0) + 1);
        keys.set(idOf(person, key.fingerprint), {
          person,
          category,
          key: key.key,
          fingerprint: key.fingerprint,
          kid: key.kid,
          hold: null,
          lastActiveAt,
          retainedSince: since,
          dueHold: null,
        });
      },
      touch: async (person, lastActiveAt) => {
        for (const kept of of(person)) {
          if (
            kept.retainedSince === null &&
            (kept.lastActiveAt === null || kept.lastActiveAt < lastActiveAt)
          ) {
            update(kept, { lastActiveAt, dueHold: null });
          }
        }
      },
      noteEnded: async (person, fingerprint, endedMoves) => {
        const kept = keys.get(idOf(person, fingerprint));
        if (kept !== undefined) update(kept, { endedMoves });
      },
      noteOrigins: async (person, fingerprint, origins) => {
        const kept = keys.get(idOf(person, fingerprint));
        if (kept !== undefined) update(kept, { origins });
      },
      listDue: async ({ category, activeBefore, releasedBy, limit }) => {
        const before = activeBefore?.toISOString();
        return due(category, releasedBy)
          .filter((kept) => before === undefined || kept.lastActiveAt <= before)
          .sort(
            sortedBy(
              (a, b) =>
                precedes(a.lastActiveAt, b.lastActiveAt) ||
                (a.lastActiveAt === b.lastActiveAt && personFirst(a, b)),
            ),
          )
          .slice(0, limit)
          .map(dueKeyOf);
      },
      holdDue: async (person, fingerprint, lastActiveAt, hold) => {
        const kept = keys.get(idOf(person, fingerprint));
        if (kept?.lastActiveAt === lastActiveAt) update(kept, { dueHold: hold });
      },
      nextDueHoldEnd: async ({ category, after }) =>
        earliestHoldEnd(
          due(category, undefined).map(({ dueHold }) => dueHold),
          after,
        ),
      listRetained: async ({ except, releasedBy, limit }) =>
        retainedOutside(except)
          .filter((kept) => isReleasedBy(kept.dueHold, releasedBy))
          .sort(
            sortedBy(
              (a, b) =>
                precedes(a.retainedSince, b.retainedSince) ||
                (a.retainedSince === b.retainedSince && personFirst(a, b)),
            ),
          )
          .slice(0, limit)
          .map(dueKeyOf),
      nextRetainedHoldEnd: async ({ except, after }) =>
        earliestHoldEnd(
          retainedOutside(except).map(({ dueHold }) => dueHold),
          after,
        ),
      listWrappedUnder: async ({ kids, releasedBy, limit }) =>
        [...keys.values()]
          .filter((kept) => kids.includes(kept.kid))
          .filter(({ hold }) => isReleasedBy(hold, releasedBy))
          .sort(byPerson)
          .slice(0, limit)
          .map((kept) => ({
            person: kept.person,
            category: kept.category,
            key: stored(kept),
            hold: kept.hold,
          })),
      rewrap: async (person, from, to) => {
        const kept = keys.get(idOf(person, from.fingerprint));
        if (!isHeldBy(kept, from)) return false;
        update(kept, { key: to.key, kid: to.kid, hold: null });
        return true;
      },
      hold: async (person, from, hold) => {
        const kept = keys.get(idOf(person, from.fingerprint));
        if (isHeldBy(kept, from)) update(kept, { hold });
      },
      nextHoldEnd: async ({ kids, after }) =>
        earliestHoldEnd(
          [...keys.values()].filter((kept) => kids.includes(kept.kid)).map(({ hold }) => hold),
          after,
        ),
      countWrappedUnder: async ({ kids }) =>
        [...keys.values()].filter((key) => kids.includes(key.kid)).length,
      supersede: async (person, from, to) => {
        const kept = keys.get(idOf(person, from.fingerprint));
        if (!isHeldBy(kept, from)) return false;
        keys.delete(idOf(person, from.fingerprint));
        keys.set(idOf(person, to.fingerprint), {
          ...kept,
          key: to.key,
          fingerprint: to.fingerprint,
          kid: to.kid,
          hold: null,
        });
        for (const old of supersededBy(person, from.fingerprint)) {
          superseded.set(idOf(person, old.fingerprint), { ...old, successor: to.fingerprint });
        }
        superseded.set(idOf(person, from.fingerprint), {
          person,
          fingerprint: from.fingerprint,
          successor: to.fingerprint,
          key: from.key,
          kid: from.kid,
          supersededAt: to.at,
        });
        return true;
      },
      predecessors: async (person, fingerprints) =>
        fingerprints
          .flatMap((fingerprint) => supersededBy(person, fingerprint))
          .map(({ fingerprint }) => fingerprint)
          .sort(codePointOrder),
      countSuperseded: async () =>
        [...superseded.values()].filter(({ key }) => key !== null).length,
      destroySuperseded: async () => {
        let destroyed = 0;
        for (const [id, old] of superseded) {
          if (old.key === null) continue;
          superseded.set(id, { ...old, key: null, kid: null });
          destroyed += 1;
        }
        return destroyed;
      },
      releaseHolds: async () => {
        const held = [...keys.values()].filter(({ hold }) => hold !== null);
        for (const kept of held) update(kept, { hold: null });
        return held.length;
      },
      countDue: async ({ category, activeBefore }) => {
        const before = activeBefore?.toISOString();
        return due(category, undefined).filter(
          (kept) => before === undefined || kept.lastActiveAt <= before,
        ).length;
      },
      countRetained: async ({ except }) => retainedOutside(except).length,
      releaseDueHolds: async () => {
        const held = [...keys.values()].filter(({ dueHold }) => dueHold !== null);
        for (const kept of held) update(kept, { dueHold: null });
        return held.length;
      },
    },
    // A superseded key's entry is named apart, since a transaction puts back each it changes.
    entries: {
      read: (id) => entriesOf(id).entries.read(entriesOf(id).at),
      putBack: (id, before, after) => {
        const { entries, at } = entriesOf(id);
        entries.putBack(at, before, after);
      },
      list: () => [
        ...keyEntries.list(),
        ...supersededEntries.list().map(([at, old]) => [`${SUPERSEDED_ENTRY}${at}`, old] as const),
      ],
    },
    keyRows: () => [...keys.values()].map((kept) => ({ ...kept })),
    supersededRows: () => [...superseded.values()].map((old) => ({ ...old })),
    categoryRows: () => [...recorded.keys()].map((category) => ({ category })),
    unrecord: (category) => {
      const left = (recorded.get(category) ?? 0) - 1;
      if (left > 0) recorded.set(category, left);
      else recorded.delete(category);
    },
  };
};
