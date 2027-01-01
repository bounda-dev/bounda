import {
  coverOf,
  expectedOf,
  historyRebuilt,
  historyWith,
  opens,
  rebuiltCopy,
  redactable,
  refuses,
  writtenIn,
} from "./expected.ts";
import { type Category, type Declaration, lawsLeft } from "./registry.ts";
import {
  type Accepted,
  CATEGORIES,
  type Copied,
  DAY_MS,
  type Database,
  type Defect,
  type Entry,
  endOf,
  FIELDS,
  type Forgetting,
  isScheduling,
  isWrite,
  type Key,
  keepsLess,
  type Person,
  type Place,
  RETENTIONS,
  type Reason,
  type Restriction,
  type Rule,
  type Rules,
  rulesOf,
  type State,
  type Step,
  type Value,
  type Write,
  type Written,
  widest,
} from "./state.ts";

// What a step does to the personal data an app holds, as Bounda promises it.

type Draft = { -readonly [Field in keyof State]: State[Field] } & {
  ledger: Entry[];
  now: number;
  defects: Set<Defect>;
  // Whether a redaction reached an invoice, for which the histories are rebuilt.
  redacted: boolean;
};

export const initial = (declared: Declaration, now: number): State =>
  stepping(
    {
      declared,
      db: {
        order: 0,
        keys: [],
        values: [],
        forgettings: [],
        reminders: [],
        restrictions: [],
        activity: {
          ana: { last: null, forgotten: false },
          bo: { last: null, forgotten: false },
        },
        accounts: {},
        histories: {},
        follows: {},
        followed: [],
        held: [],
        accepted: null,
        applied: 0,
      },
      ledger: [],
      ledgerAccepted: null,
      copy: null,
      nextId: 1,
      handed: [],
    },
    now,
    start,
  ).state;

const keyOf = (draft: Draft, id: number | "clear" | null): Key | undefined =>
  draft.db.keys.find((key) => key.id === id);

const inForce = (draft: Draft, person: Person, category: Category): Key | undefined =>
  draft.db.keys.find(
    (key) => key.person === person && key.category === category && key.keptBy === null,
  );

const given = (draft: Draft, person: Person, category: Category): Key => {
  const held = inForce(draft, person, category);
  if (held !== undefined) return held;
  const { last, forgotten } = draft.db.activity[person];
  const key: Key = {
    id: draft.nextId,
    person,
    category,
    lastActive: forgotten ? null : last,
    keptBy: null,
    moved: false,
  };
  draft.nextId += 1;
  draft.db.keys.push(key);
  return key;
};

// The key of the category what a forgetting kept in another goes on being kept under.
const keptAs = (draft: Draft, { person, keptBy, lastActive }: Key, category: Category): Key => {
  const held = draft.db.keys.find(
    (key) =>
      key.person === person &&
      key.category === category &&
      key.keptBy === keptBy &&
      key.lastActive === lastActive,
  );
  if (held !== undefined) return held;
  const key: Key = { id: draft.nextId, person, category, lastActive, keptBy, moved: true };
  draft.nextId += 1;
  draft.db.keys.push(key);
  return key;
};

const ruledSince = (known: Accepted | null, rules: Rules, now: number): Accepted["ruled"] =>
  Object.fromEntries(
    CATEGORIES.map((name) => [
      name,
      known !== null && JSON.stringify(known.rules[name]) === JSON.stringify(rules[name])
        ? known.ruled[name]
        : now,
    ]),
  ) as Record<Category, number>;

// Every rule of each category that is not in force any more, a copy's own and the ledger's.
const ruledBefore = (
  known: readonly (Accepted | null)[],
  ruled: Accepted["ruled"],
): Accepted["ruledBefore"] =>
  Object.fromEntries(
    CATEGORIES.map((name) => {
      const rules = new Map(
        known.flatMap((accepted) =>
          accepted === null
            ? []
            : [
                ...accepted.ruledBefore[name],
                { rule: accepted.rules[name], since: accepted.ruled[name] },
              ].map((each) => [each.since, each] as const),
        ),
      );
      return [
        name,
        [...rules.values()]
          .filter(({ since }) => since < ruled[name])
          .sort((one, other) => one.since - other.since),
      ];
    }),
  ) as unknown as Accepted["ruledBefore"];

// The rule the database held the category to at `at`, the first known for any time before.
const ruleAt = ({ rules, ruled, ruledBefore }: Accepted, name: Category, at: number): Rule => {
  if (ruled[name] <= at) return rules[name];
  const before = ruledBefore[name];
  return (before.findLast(({ since }) => since <= at) ?? before[0])?.rule ?? rules[name];
};

const placeIn = (accepted: Accepted | null): Place | null =>
  accepted === null || accepted.address === null
    ? null
    : { address: accepted.address, since: accepted.since };

// Where the address was at `at`, the first place known for any time before.
const placeAt = (accepted: Accepted | null, at?: number): Place | null => {
  const places = [...(accepted?.before ?? []), placeIn(accepted)].filter((place) => place !== null);
  if (at === undefined) return places.at(-1) ?? null;
  return places.findLast(({ since }) => since <= at) ?? places[0] ?? null;
};

// The address in `address` from `now`, after everywhere it was.
const movedTo = (
  known: Accepted | null,
  address: readonly Category[] | null,
  now: number,
): Pick<Accepted, "address" | "since" | "before"> => {
  const place = placeIn(known);
  if (known !== null && address?.join() === place?.address.join()) {
    return { address, since: known.since, before: known.before };
  }
  // Past the last, as the app dates it, though both fell at one moment.
  const since = Math.max(now, (place?.since ?? 0) + 1);
  return { address, since, before: [...(known?.before ?? []), ...(place ? [place] : [])] };
};

// Each category the address may be in, with where it has to be taken first, and the one it counts as
// there for what was accepted of it.
type Held = ReadonlyMap<Category, { readonly there: Category; readonly as: Category }>;

const heldIn = (address: readonly Category[], into = address): Held =>
  new Map(
    address.map((name) => [
      name,
      { there: name, as: into.includes(name) ? name : (into.at(-1) as Category) },
    ]),
  );

const waitsIn = ({ db: { accepted } }: Draft, category: Category): boolean =>
  accepted?.address?.slice(0, -1).includes(category) === true;

const everyPlace = (accepted: Accepted | null): readonly Place[] =>
  [...(accepted?.before ?? []), placeIn(accepted)].filter((place) => place !== null);

// Where the moves since took an address that was in `from`, but for those that waited.
const takenBy = (places: readonly Place[], since: number, from: Category): Category =>
  places
    .filter((place) => place.since > since)
    .reduce(
      (category, { address }) =>
        address.includes(category) ? category : (address.at(-1) as Category),
      from,
    );

// Where the address is in a database that may be a copy: in those it left, each with where the
// database it was taken from had brought it since.
const heldBy = (accepted: Accepted | null, ledger: Accepted | null): Held => {
  const places = everyPlace(ledger);
  const from = placeIn(accepted) ?? places[0];
  if (from === undefined) return new Map();
  return new Map(
    from.address.map((name) => {
      const there = takenBy(places, from.since, name);
      return [name, { there, as: there }];
    }),
  );
};

// What a start accepts by itself: what keeps as much or more, and what no data is held of. A move
// is judged by everywhere the address may be, in `held`, and by where the deploy it replaces, which
// did none of its work, had it marked, in `over`. What a copy holds is judged where it was brought.
const settle = (
  draft: Draft,
  held = heldBy(draft.db.accepted, draft.ledgerAccepted),
  over?: Category,
): void => {
  const { db, ledgerAccepted } = draft;
  const declared = rulesOf(draft.declared);
  const own = draft.declared.address;
  const behind = db.accepted === null ? null : ledgerAccepted;
  const ruled = behind?.rules ?? db.accepted?.rules;
  const sealed = (name: Category): boolean =>
    name === "default" ? db.order > 0 : db.keys.some((key) => key.category === name);
  // What the address may have in each, and what it may have on its way there, accepted or waiting.
  const marked = over ?? (placeIn(behind) ?? placeIn(db.accepted))?.address.at(-1);
  const bound = new Set(
    [...held].flatMap(([name, { as }]) =>
      sealed(name) ? [as, ...(marked === own ? [own] : [])] : [],
    ),
  );
  const holds = (name: Category): boolean => sealed(name) || bound.has(name);
  const rules = Object.fromEntries(
    CATEGORIES.map((name) => [
      name,
      ruled === undefined || !holds(name) ? declared[name] : widest(ruled[name], declared[name]),
    ]),
  ) as unknown as Rules;
  const asks = (name: Category): boolean => own !== null && keepsLess(declared[own], rules[name]);
  const next =
    own === null
      ? (behind?.address ?? null)
      : [
          ...new Set([
            ...[...held].flatMap(([name, { there, as }]) =>
              there !== own && sealed(name) && asks(there) && asks(as) ? [there] : [],
            ),
            own,
          ]),
        ];
  // A move the ledger says waited and that has nothing to wait for in the copy was accepted by
  // nobody.
  const undone =
    behind !== null &&
    JSON.stringify(behind) !== JSON.stringify(db.accepted) &&
    behind.before.length > 0 &&
    behind.address?.at(-1) === own &&
    behind.address?.join() !== next?.join();
  const since = ruledSince(behind ?? db.accepted, rules, draft.now);
  db.accepted = {
    rules,
    ruled: since,
    ruledBefore: ruledBefore([db.accepted, behind], since),
    ...(undone
      ? { address: next, since: draft.now, before: behind?.before ?? [] }
      : movedTo(placeIn(behind) === null ? db.accepted : behind, next, draft.now)),
  };
  draft.ledgerAccepted = db.accepted;
};

// The rules that keep a category, each alone enough: what the code declares, what the database
// accepted, and those of the category the address waits to move to. At `at`, what the database had
// accepted by then alone, and where the address waited to move to then.
const keptUnder = (draft: Draft, category: Category, at?: number): readonly Rule[] => {
  const declared = rulesOf(draft.declared);
  const accepted = draft.db.accepted as Accepted;
  const place = placeAt(accepted, at);
  const own = at === undefined ? draft.declared.address : (place?.address.at(-1) ?? null);
  const into =
    own !== null && own !== category && place?.address.includes(category) === true ? own : null;
  return [category, ...(into === null ? [] : [into])].flatMap((name) =>
    at === undefined ? [declared[name], accepted.rules[name]] : [ruleAt(accepted, name, at)],
  );
};

const outlives = (draft: Draft, category: Category, reason: Reason, at?: number): boolean =>
  keptUnder(draft, category, at).some((rule) =>
    reason === "objection" ? rule.objection : rule.request,
  );

const kept = (draft: Draft, category: Category, from: number, at?: number): number =>
  Math.max(...keptUnder(draft, category, at).map((rule) => endOf(from, rule)));

const restricted = (draft: Draft, person: Person, category: Category): boolean =>
  draft.db.restrictions.some(
    (one) => one.person === person && (one.category === null || one.category === category),
  );

interface Forget {
  readonly person: Person;
  // Categories, the person as a whole when `null`, or keys.
  readonly only: readonly Category[] | null;
  readonly keys?: readonly number[];
  readonly reason: Reason;
  // A ledger's entry: when it was asked for, the keys it names, which are all it may reach, and what
  // its database kept.
  readonly named?: readonly number[];
  readonly at?: number;
  readonly retained?: readonly Category[];
}

const coversKey = (draft: Draft, { person, only, keys, reason, at }: Forget, key: Key): boolean => {
  if (key.person !== person) return false;
  if (keys !== undefined) return keys.includes(key.id);
  if (only !== null && !only.includes(key.category)) return false;
  // An objection ends what an earlier forgetting kept of what it reaches.
  const ended =
    reason === "objection" &&
    key.category === "records" &&
    (draft.declared.records.exempt ||
      (at !== undefined && outlives(draft, key.category, "requested", at))) &&
    !outlives(draft, key.category, reason, at);
  return key.keptBy === null || ended;
};

const covers = (draft: Draft, asked: Forget): readonly Key[] =>
  draft.db.keys.filter(
    (key) => asked.named?.includes(key.id) !== false && coversKey(draft, asked, key),
  );

const forget = (draft: Draft, asked: Forget): void => {
  const { db, now } = draft;
  const { person, only, keys, reason, at = now } = asked;
  // It goes by where the address is, though no walk moved it yet.
  if (asked.named === undefined) place(draft, person);
  const covered = covers(draft, asked);
  // Before anything goes: what a retention names is what it found in force.
  const entryOnly =
    keys === undefined
      ? only
      : covered.filter(({ keptBy }) => keptBy === null).map(({ category }) => category);
  db.order += 1;
  const order = db.order;
  const gone = new Set<Category>();
  for (const key of covered) {
    const from = db.activity[person].last ?? now;
    // Applied again, it keeps what its database kept, which may have seen what a copy never did.
    const keeps =
      asked.retained?.includes(key.category) ?? outlives(draft, key.category, reason, asked.at);
    if (keys === undefined && keeps && kept(draft, key.category, from) > now) {
      key.keptBy = order;
      key.lastActive = from;
      for (const value of db.values) if (value.under === key.id) value.kept = true;
      continue;
    }
    if (key.keptBy === null || keys === undefined) gone.add(key.category);
    db.keys = db.keys.filter((held) => held !== key);
  }
  const left = db.keys.filter((key) => key.person === person);
  const holding = new Set(left.filter((key) => key.keptBy === null).map((key) => key.category));
  const keeping = new Set(left.filter((key) => key.keptBy !== null).map((key) => key.category));
  const named = keys === undefined ? (only ?? CATEGORIES) : [...gone];
  const whole = keys === undefined && only === null && holding.size === 0;
  const categories = named.filter(
    (name) => gone.has(name) || (!keeping.has(name) && !holding.has(name)),
  );
  const retained = keys === undefined ? named.filter((name) => keeping.has(name)) : [];
  const ids = covered.map(({ id }) => id);
  db.forgettings.push({ order, person, whole, categories, retained, at, reason, keys: ids });
  if (asked.named === undefined) {
    draft.ledger.push({
      kind: "forgetting",
      person,
      only: entryOnly,
      reason,
      at,
      keys: ids,
      retained: retained.filter((name) => !categories.includes(name)),
    });
    db.applied = draft.ledger.length;
  }
  if (whole) db.activity[person].forgotten = true;
  // What waits to run or failed goes with any of the keys its payload is sealed under.
  db.reminders = db.reminders.filter(({ values }) =>
    values.every(({ under }) => keyOf(draft, under)?.keptBy === null),
  );
};

// Whether the app's retention ended of a person as a whole. As an entry judges it, at `at`, whether
// they were forgotten or never active tells nothing: its database saw them since the copy.
const idle = (draft: Draft, person: Person, at?: number): boolean => {
  const { last, forgotten } = draft.db.activity[person];
  return (
    draft.declared.idle !== null &&
    (at !== undefined || (last !== null && !forgotten)) &&
    !draft.db.restrictions.some((one) => one.person === person) &&
    kept(draft, "default", last ?? 0, at) <= draft.now
  );
};

// The key as an entry of a retention judges it: by its person's last event where nothing says when
// it was last active, as one given once they were forgotten, for a command alone, and as one long
// over where there is none. The database that wrote the entry destroyed it for what they did since,
// which a copy from before that never saw.
const asRecorded = ({ db }: Draft, key: Key): Key => ({
  ...key,
  lastActive: key.lastActive ?? db.activity[key.person].last ?? 0,
});

// Whether the retention of a key ended, or what a forgetting kept it for.
const ended = (draft: Draft, { person, category, lastActive, keptBy }: Key, at?: number): boolean =>
  !restricted(draft, person, category) &&
  ((category !== "default" &&
    lastActive !== null &&
    kept(draft, category, lastActive, at) <= draft.now) ||
    (keptBy !== null && !outlives(draft, category, "requested", at)));

const sweep = (draft: Draft): boolean => {
  const { db } = draft;
  for (const person of ["ana", "bo"] as const) {
    if (!idle(draft, person)) continue;
    forget(draft, { person, only: null, reason: "retention" });
    return true;
  }
  const due = db.keys.find((key) => ended(draft, key));
  if (due === undefined) return false;
  forget(draft, { person: due.person, only: null, keys: [due.id], reason: "retention" });
  return true;
};

// Seals the address where the code marks it: in the clear until then, or in another category,
// where it stays while the move waits. In the clear, it is left as the first forgetting since left
// the category. Moved, it follows its key: what forgettings did to the category before it was the
// address's is nothing to it, and one since destroys nothing the category kept of what was there.
const move = (draft: Draft, values: readonly Value[] = draft.db.values): void => {
  const { db } = draft;
  const own = draft.declared.address;
  if (own === null) return;
  const { rules, ruled, address, since } = db.accepted as Accepted;
  const declared = rulesOf(draft.declared)[own];
  for (const value of values) {
    if (value.field !== "address" || value.under === null || value.redacted) continue;
    const from = value.under === "clear" ? null : keyOf(draft, value.under);
    if (from === undefined || from?.category === own) continue;
    if (
      from !== null &&
      address?.includes(from.category) === true &&
      keepsLess(declared, rules[from.category])
    ) {
      continue;
    }
    const reaching = db.forgettings.filter(
      (one) =>
        one.person === value.person &&
        one.order > value.order &&
        (from === null || one.at >= since) &&
        coverOf(one, own) !== null,
    );
    const spares = (one: Forgetting): boolean =>
      from !== null &&
      ruled[own] <= one.at &&
      (one.reason === "objection"
        ? rules[own].objection
        : (one.reason === "requested" || one.whole) && rules[own].request);
    const objected = reaching.some(
      (one) =>
        one.reason === "objection" &&
        coverOf(one, own) === "forgot" &&
        !spares(one) &&
        !(from !== null && from.keptBy !== null && one.keys.includes(from.id)),
    );
    if (from !== null && from.keptBy !== null) {
      value.under = objected ? null : keptAs(draft, from, own).id;
      continue;
    }
    const [first] = reaching;
    if (first === undefined) {
      value.under = given(draft, value.person, own).id;
      continue;
    }
    if (from !== null && coverOf(first, own) === "forgot" && spares(first)) {
      const lastActive = Math.min(from.lastActive ?? first.at, first.at);
      value.under = objected
        ? null
        : keptAs(draft, { ...from, keptBy: first.order, lastActive }, own).id;
      value.kept ||= !objected;
      continue;
    }
    const latest = db.keys
      .filter(
        (key) =>
          key.person === value.person &&
          key.category === own &&
          !key.moved &&
          key.keptBy !== null &&
          key.keptBy <= first.order,
      )
      .at(-1);
    const retained = coverOf(first, own) === "retained" ? latest : undefined;
    value.under = retained?.id ?? null;
    value.kept ||= retained !== undefined;
  }
};

interface Placed {
  readonly value: Value;
  readonly from: Key;
  readonly into: Category;
}

// Where an address written at `written` and sealed in `from` was at `at`: where it was written, and
// then wherever each move took it, but for one that waited.
const whereAt = (accepted: Accepted, from: Category, written: number, at: number): Category => {
  const last = placeAt(accepted, at) as Place;
  if (last.address.slice(0, -1).includes(from)) return from;
  const places = [...accepted.before, placeIn(accepted) as Place];
  const known = places.slice(0, places.findIndex(({ since }) => since === last.since) + 1);
  const first = known.findLastIndex(({ since }) => since <= written);
  let category = known[Math.max(first, 0)]?.address.at(first === -1 ? 0 : -1) as Category;
  for (const { address } of known.slice(Math.max(first, 0) + 1)) {
    if (!address.includes(category)) category = address.at(-1) as Category;
  }
  return category;
};

// Each address the person holds sealed, and where it belonged at `at`: where it was then, for one
// written by then, and where it is now for the rest.
const placesOf = (draft: Draft, person: Person, at?: number): readonly Placed[] => {
  const { accepted, values } = draft.db;
  const own = draft.declared.address;
  if (own === null || accepted === null || accepted.before.length === 0) return [];
  return values.flatMap((value) => {
    if (value.person !== person || value.field !== "address" || value.redacted) return [];
    const from = keyOf(draft, value.under);
    if (from === undefined) return [];
    const { category } = from;
    const stays = accepted.address?.includes(category) === true ? category : own;
    const into =
      at !== undefined && value.at <= at ? whereAt(accepted, category, value.at, at) : stays;
    return [{ value, from, into }];
  });
};

// Whether nobody accepted an address leaving `from`, where it was at `at`, for where it is now: that
// keeps less, and so does where a move since goes, with no acceptance of it.
const leftWaiting = (draft: Draft, from: Category, at: number): boolean => {
  const accepted = draft.db.accepted as Accepted;
  const declared = rulesOf(draft.declared);
  const own = draft.declared.address;
  if (own !== null && !keepsLess(declared[own], accepted.rules[from])) return false;
  let category = from;
  let place = placeAt(accepted, at) as Place;
  for (const next of [...accepted.before, placeIn(accepted) as Place]) {
    if (next.since <= place.since) continue;
    const into = next.address.at(-1) as Category;
    const taken = place.address.slice(0, -1).includes(category) && into === place.address.at(-1);
    place = next;
    if (next.address.includes(category)) continue;
    if (!taken && keepsLess(declared[into], accepted.rules[category])) return true;
    category = into;
  }
  return place.address.slice(0, -1).includes(category);
};

// Whether an address in `into` at `at` was past its days in the category it was in at one of the moves
// since: the database had ended it by then, so nobody was asked about it.
const endedOnItsWay = (draft: Draft, { value, from, into }: Placed, at: number): boolean => {
  const accepted = draft.db.accepted as Accepted;
  const { last } = draft.db.activity[value.person];
  const active = from.keptBy === null ? last : from.lastActive;
  if (active === null) return false;
  let category = into;
  for (const { address, since } of everyPlace(accepted)) {
    if (since <= at || address.includes(category)) continue;
    const days = Math.max(
      endOf(active, ruleAt(accepted, category, since)),
      kept(draft, category, active, since - 1),
    );
    if (!restricted(draft, value.person, category) && days <= since) return true;
    category = address.at(-1) as Category;
  }
  return false;
};

// Where a move that waits had taken an address in `from` at `since`, `null` when it waits nowhere else.
const broughtTo = (draft: Draft, from: Category, since: number): Category | null => {
  const { accepted } = draft.db;
  const there = takenBy(accepted?.before ?? [], since, from);
  return there !== from && waitsIn(draft, there) ? there : null;
};

// Puts the person's addresses there, before a forgetting, resolving to the keys of those written by
// `at`, which an entry reached whatever keys it names.
const place = (draft: Draft, person: Person, at?: number): readonly number[] => {
  const placed = placesOf(draft, person, at);
  for (const one of placed) {
    const { value, from, into } = one;
    const { accepted } = draft.db;
    if (
      at !== undefined &&
      value.at <= at &&
      into !== draft.declared.address &&
      accepted?.address?.includes(into) === false &&
      broughtTo(draft, into, at) === null &&
      leftWaiting(draft, into, at) &&
      !endedOnItsWay(draft, one, at)
    ) {
      draft.db.accepted = { ...accepted, address: [into, ...accepted.address] };
    }
    if (into === from.category) continue;
    if (into === draft.declared.address && !waitsIn(draft, from.category)) move(draft, [value]);
    else {
      value.under =
        from.keptBy === null ? given(draft, person, into).id : keptAs(draft, from, into).id;
    }
  }
  return placed.flatMap(({ value }) =>
    at !== undefined && value.at <= at && typeof value.under === "number" ? [value.under] : [],
  );
};

// Whether the days of something of the person are over.
const isDue = (draft: Draft, person: Person): boolean =>
  idle(draft, person) || draft.db.keys.some((key) => key.person === person && ended(draft, key));

const isRestricted = ({ db }: Draft, person: Person): boolean =>
  db.restrictions.some((one) => one.person === person);

const converge = (draft: Draft): void => {
  const freed = draft.db.held.filter((person) => !isRestricted(draft, person));
  if (freed.some((person) => isDue(draft, person))) draft.defects.add("LIFT-AFTER-DAYS");
  while (sweep(draft)) {
    // One forgetting at a time, as each may end what another keeps.
  }
  move(draft);
  while (sweep(draft)) {
    // What moved goes by the rules of where it is now.
  }
};

// A rebuild projects what the event gives the column now, whatever its copy held.
const project = ({ db }: Draft): void => {
  for (const value of db.values) {
    if (value.copiedUnder === null || !opens({ db }, value)) continue;
    const copy = rebuiltCopy(db, value);
    value.copiedUnder = copy?.column.id ?? "none";
    value.copiedFrom = copy?.source?.id ?? null;
  }
};

const redact = (draft: Draft, text: string): void => {
  const value = draft.db.values.find((one) => one.text === text);
  if (value === undefined) return;
  draft.db.order += 1;
  value.redacted = true;
  if (value.type === "InvoiceIssued") draft.redacted = true;
};

const rebuildHistories = (draft: Draft): void => {
  draft.db.histories = Object.fromEntries(
    (Object.keys(draft.db.histories) as Person[]).flatMap((person) => {
      const history = historyRebuilt(draft, person);
      return history === undefined ? [] : [[person, history]];
    }),
  );
};

// Takes the addresses where a move that waits had them, from where they were at `since`.
const bring = (draft: Draft, values: readonly Value[], since: number): void => {
  for (const value of values) {
    if (value.field !== "address" || value.redacted) continue;
    const from = keyOf(draft, value.under);
    if (from === undefined) continue;
    const there = broughtTo(draft, from.category, since);
    if (there === null) continue;
    value.under =
      from.keptBy === null ? given(draft, value.person, there).id : keptAs(draft, from, there).id;
  }
};

// Applies a forgetting of the ledger again to the person's addresses where they were when it was
// asked for, each going on from there. One of the retention of a category, which gives `keys`, also
// ends those that were in it.
const forgetAgain = (draft: Draft, asked: Forget & { readonly at: number }): void => {
  const { person, only, keys, at } = asked;
  const placed = place(draft, person, at);
  const named = [...(asked.named ?? []), ...placed];
  const left = placed.filter((id) => only?.includes(keyOf(draft, id)?.category as Category));
  forget(draft, { ...asked, named, ...(keys && { keys: [...keys, ...left] }) });
  const { values } = draft.db;
  bring(
    draft,
    values.filter((value) => value.person === person && value.at <= at),
    at,
  );
};

// `moved`: whether the code marks the address elsewhere since, which the copy has yet to walk.
const reconcile = (draft: Draft, moved: boolean): void => {
  const { db, ledger } = draft;
  // Who an earlier forgetting left something by law that the copy never held.
  const unheld = new Set<Person>();
  for (const entry of ledger.slice(db.applied)) {
    switch (entry.kind) {
      case "forgetting": {
        const { person, only, reason, keys, at, retained } = entry;
        const asked = { person, only, reason, named: keys, at, retained };
        // Whether it reached an address where it was then, under the key of where the copy has it.
        const reached = (takes: (key: Key) => boolean = () => true): boolean =>
          placesOf(draft, person, at).some(({ value, from, into }) => {
            const there = { ...from, category: into };
            return value.at <= at && coversKey(draft, asked, there) && takes(there);
          });
        if (reason !== "retention") {
          if (only === null && keys.length === 0 && db.activity[person].last !== null) {
            draft.defects.add("NOTHING-HELD");
          }
          if (moved && only === null && keys.length === 0 && unheld.has(person)) {
            draft.defects.add("NOTHING-HELD");
          }
          if (
            retained.some(
              (category) =>
                !db.keys.some((key) => key.person === person && key.category === category),
            )
          ) {
            unheld.add(person);
          }
          if (covers(draft, asked).length > 0 || reached()) {
            forgetAgain(draft, asked);
          }
        } else if (only === null) {
          if (idle(draft, person, at)) {
            forgetAgain(draft, asked);
          }
        } else {
          const endedThen = (key: Key): boolean => ended(draft, asRecorded(draft, key), at);
          const due = db.keys.filter((key) => keys.includes(key.id) && endedThen(key));
          if (due.length > 0 || reached(endedThen)) {
            forgetAgain(draft, { ...asked, keys: due.map(({ id }) => id) });
          }
        }
        break;
      }
      case "redaction":
        redact(draft, entry.text);
        // It rebuilds the read models, in the copy restored too.
        project(draft);
        break;
      case "restriction":
        db.order += 1;
        db.restrictions.push(entry.restriction);
        break;
      case "lift":
        db.order += 1;
        db.restrictions = db.restrictions.filter(({ id }) => !entry.ids.includes(id));
        break;
    }
  }
  db.applied = ledger.length;
};

const isMovedFrom = (accepted: Accepted | null, address: Category | null): boolean =>
  (accepted?.address?.at(-1) ?? null) !== address;

// Where the address moves, the app forgets again whoever the copy held nothing of, which is an
// event: what an empty copy accepts from then on waits for the operator, as in its database. Not
// who was given a command since.
const forgetUnheld = ({ db, ledger }: Draft): void => {
  const unheld = ledger.some(
    (entry) =>
      entry.kind === "forgetting" &&
      entry.reason !== "retention" &&
      entry.only === null &&
      entry.keys.length === 0 &&
      !db.reminders.some(({ person }) => person === entry.person),
  );
  if (db.order === 0 && unheld) db.order = 1;
};

// A deploy replaced before it did any of its work: it moved nothing, and what it found to ask is
// asked again of the one that replaces it, of where the address was and where it would have been.
const replaced = (draft: Draft, address: Category): Held => {
  const was = draft.db.accepted as Accepted;
  draft.declared = { ...draft.declared, address };
  settle(draft);
  const { address: next, rules, ruled, ruledBefore: before } = draft.db.accepted as Accepted;
  draft.db.accepted = { ...was, rules, ruled, ruledBefore: before };
  draft.ledgerAccepted = draft.db.accepted;
  if (isMovedFrom(was, address)) forgetUnheld(draft);
  const places = next ?? [];
  return new Map([...heldIn(was.address ?? [], places), ...heldIn(places)]);
};

// Whether anything the database holds is under the key.
const sealsSome = (db: Database, { id }: Key): boolean =>
  db.values.some((value) => [value.under, value.copiedUnder, value.copiedFrom].includes(id)) ||
  db.followed.some(({ under, from }) => under === id || from === id) ||
  db.reminders.some(({ values }) => values.some(({ under }) => under === id)) ||
  Object.values(db.histories).some((history) => history?.under === id);

const start = (draft: Draft, held?: Held, over?: Category): void => {
  const { nextId, db } = draft;
  const since = db.accepted?.since;
  const behind = db.applied < draft.ledger.length;
  const moved = isMovedFrom(db.accepted, draft.declared.address);
  settle(draft, held, over);
  if (moved) forgetUnheld(draft);
  reconcile(draft, moved);
  if (since !== undefined) bring(draft, db.values, since);
  converge(draft);
  // The app takes each value straight to where it ends, so nothing keeps a key it only went through.
  if (behind) db.keys = db.keys.filter((key) => key.id < nextId || sealsSome(db, key));
};

/**
 * What a step leaves, and the defects it would run into, for which it is not taken.
 */
export interface After {
  readonly state: State;
  readonly defects: ReadonlySet<Defect>;
}

// A reminder that fails leaves an event of its own.
const remind = ({ db, now }: Draft): void => {
  for (const reminder of db.reminders) {
    if (reminder.ran || reminder.at > now) continue;
    reminder.ran = true;
    db.order += 1;
  }
};

const isActive = ({ db, now }: Draft, person: Person): void => {
  db.activity[person] = { last: now, forgotten: false };
  for (const key of db.keys) {
    if (key.person === person && key.keptBy === null) key.lastActive = now;
  }
};

// Runs, in order, the steps of the process a restriction held, once it is lifted. Each is then an
// activity of its person.
const release = (draft: Draft): void => {
  const { db } = draft;
  for (const person of db.held.splice(0)) {
    if (isRestricted(draft, person)) db.held.push(person);
    else if (follow(draft, person, null)) isActive(draft, person);
  }
};

const stepping = (state: State, now: number, work: (draft: Draft) => void): After => {
  const draft: Draft = {
    ...structuredClone(state),
    now,
    defects: new Set(),
    redacted: false,
  } as Draft;
  draft.handed = [];
  remind(draft);
  work(draft);
  release(draft);
  if (draft.redacted) rebuildHistories(draft);
  // Those a copy restored has yet to run.
  remind(draft);
  const { now: _, redacted: __, defects, ...after } = draft;
  return { state: after, defects };
};

// A step of the process, at an invoice with its tax id or at a visit. It writes back what it was
// handed as it was, kept or in force, and nothing of what it was not. One whose state opens what a
// restriction holds waits for it to be lifted, and so do those after it: at a visit alone, as an
// invoice is refused before. Says whether it ran.
const follow = (
  draft: Draft,
  person: Person,
  invoice: { readonly taxId: string; readonly email: string } | null,
): boolean => {
  const { db, declared } = draft;
  const before = db.follows[person];
  if (before === undefined && invoice === null) return false;
  const handed = (copied: Copied | null = null): Copied | null => {
    if (copied === null) return null;
    const under = [copied.under, ...(copied.from === null ? [] : [copied.from])];
    return under.every((id) => {
      const key = keyOf(draft, id);
      return key !== undefined && (key.keptBy === null || declared.follows !== null);
    })
      ? copied
      : null;
  };
  const [first, last, email] = [handed(before?.first), handed(before?.last), handed(before?.email)];
  const read = [first, last, email].filter((copied) => copied !== null);
  const opened = read.flatMap(({ under, from }) => [keyOf(draft, under), keyOf(draft, from)]);
  if (
    db.held.includes(person) ||
    opened.some((key) => key !== undefined && restricted(draft, person, key.category))
  ) {
    db.held.push(person);
    return false;
  }
  draft.handed = [...draft.handed, ...read.map(({ text }) => text)];
  const own = (text: string, from: number | null): Copied => ({
    text,
    person,
    under: given(draft, person, "invoices").id,
    from,
  });
  const after =
    invoice === null
      ? { first, last, email }
      : {
          first: first ?? own(invoice.taxId, null),
          last: own(invoice.taxId, null),
          email: own(invoice.email, given(draft, person, "contact").id),
        };
  db.follows[person] = after;
  db.followed.push(...[after.first, after.last, after.email].filter((copied) => copied !== null));
  return true;
};

const write = (draft: Draft, step: Write, written: Written): void => {
  const { db, now } = draft;
  const { who } = step;
  if (isScheduling(step)) {
    db.reminders.push({
      person: who,
      at: now + DAY_MS / 2,
      ran: false,
      values: Object.entries(FIELDS[step.do].fields).map(([field, category]) => ({
        text: written.texts[field] as string,
        under: given(draft, who, category as Category).id,
      })),
    });
    return;
  }
  db.order += 1;
  db.activity[who] = { last: now, forgotten: false };
  if (step.do !== "visit") {
    const { type, fields } = FIELDS[step.do];
    const copied = step.do === "invoice" ? given(draft, who, "contact").id : null;
    for (const [field, marked] of Object.entries(fields)) {
      const category = marked === "address" ? draft.declared.address : (marked as Category);
      db.values.push({
        text: written.texts[field] as string,
        person: who,
        event: written.event,
        type,
        field,
        order: db.order,
        at: now,
        under: category === null ? "clear" : given(draft, who, category).id,
        copiedUnder: field === "address" ? copied : null,
        copiedFrom:
          marked === "address" && category !== null && category !== "contact"
            ? given(draft, who, category).id
            : null,
        redacted: false,
        kept: false,
      });
    }
    if (step.do === "invoice") {
      const taxId = written.texts.taxId as string;
      db.accounts[who] = { first: db.accounts[who]?.first ?? taxId, last: taxId };
      const { id } = given(draft, who, "invoices");
      db.histories[who] = historyWith(draft, db.histories[who], taxId, id);
    }
  }
  for (const key of db.keys) if (key.person === who && key.keptBy === null) key.lastActive = now;
  if (step.do === "invoice" || step.do === "visit") {
    const { taxId, email } = written.texts as { readonly taxId: string; readonly email: string };
    follow(draft, who, step.do === "invoice" ? { taxId, email } : null);
  }
};

// Whether the database accepted something the code no longer declares, which waits for `accept`.
const waits = ({ declared, db: { accepted } }: State): boolean => {
  if (accepted === null) return false;
  const rules = rulesOf(declared);
  const own = declared.address;
  return (
    CATEGORIES.some((name) => keepsLess(rules[name], accepted.rules[name])) ||
    (own !== null &&
      (accepted.address ?? []).some(
        (from) => from !== own && keepsLess(rules[own], accepted.rules[from]),
      ))
  );
};

interface End {
  readonly category: Category;
  readonly at: number;
}

// When each retention ends of what is held, as the app has it: of a person as a whole, under
// `default`, and of each key, but of what a restriction holds.
const endsOf = (state: State): readonly End[] => {
  const draft: Draft = {
    ...state,
    ledger: [...state.ledger],
    now: 0,
    defects: new Set(),
    redacted: false,
  };
  const { activity, keys, restrictions } = state.db;
  const persons = (["ana", "bo"] as const).flatMap((person) => {
    const { last, forgotten } = activity[person];
    return last === null || forgotten || restrictions.some((one) => one.person === person)
      ? []
      : [{ category: "default" as const, at: kept(draft, "default", last) }];
  });
  return [
    ...persons,
    ...keys.flatMap(({ person, category, lastActive }) =>
      category === "default" || lastActive === null || restricted(draft, person, category)
        ? []
        : [{ category, at: kept(draft, category, lastActive) }],
    ),
  ].filter(({ at }) => at !== Number.POSITIVE_INFINITY);
};

/**
 * When the next retention of each category ends, left out of one with nothing to end.
 */
export const nextEnds = (state: State): ReadonlyMap<Category, number> => {
  const next = new Map<Category, number>();
  for (const { category, at } of endsOf(state)) {
    next.set(category, Math.min(at, next.get(category) ?? at));
  }
  return next;
};

// Past the whole days a wait says, so that no sum of waits falls on the end of a retention.
const PAST_MS = 7 * 60_000;

// The app is left to do what falls due within the half hour, so no wait ends close before an end:
// of what the database or its copy holds, restricted or not, by any retention a deploy may declare.
const HOUR_MS = 60 * 60_000;

const clearOf = (state: State, at: number): number => {
  const starts = [state.db, ...(state.copy === null ? [] : [state.copy])].flatMap((db) => [
    ...Object.values(db.activity).map(({ last }) => last),
    ...db.keys.map(({ lastActive }) => lastActive),
  ]);
  const ends = starts.flatMap((start) =>
    start === null ? [] : RETENTIONS.map((retention) => endOf(start, { retention })),
  );
  const close = ends.filter((end) => end > at && end <= at + HOUR_MS);
  return close.length === 0 ? at : clearOf(state, Math.max(...close) + PAST_MS);
};

/**
 * How long a step waits from `now`, `null` when there is no moment for it to wait for.
 */
export const waitOf = (state: State, step: Step, now: number): number | null => {
  if (step.do !== "wait" && step.do !== "near") return 0;
  if (step.do === "wait") return clearOf(state, now + step.days * DAY_MS + PAST_MS) - now;
  const moments = [...new Set(endsOf(state).map(({ at }) => at))]
    .map((end) => end + (step.side === "before" ? -DAY_MS : DAY_MS))
    .filter((at) => at > now)
    .sort((one, other) => one - other);
  const moment = moments[step.nth % moments.length];
  return moment === undefined ? null : clearOf(state, moment) - now;
};

/**
 * Whether the app would take the step, for what it needs to be there.
 */
export const possible = (state: State, step: Step): boolean => {
  switch (step.do) {
    case "restrict":
      return !state.db.restrictions.some(
        ({ person, category }) => person === step.who && category === step.only,
      );
    case "lift":
      return state.db.restrictions.some(({ person }) => person === step.who);
    case "redact":
      return redactable(state, step.who).length > 0;
    case "accept":
      return waits(state);
    case "restore":
      return state.copy !== null;
    case "deploy":
      // A field once marked is never unmarked: what it sealed would be no one's.
      return step.change.address !== null;
    default:
      return true;
  }
};

const taken = (state: State, step: Step, now: number, written: Written): After =>
  stepping(state, now, (draft) => {
    const { db } = draft;
    switch (step.do) {
      case "register":
      case "invoice":
      case "file":
      case "visit":
      case "remind":
      case "greet": {
        write(draft, step, written);
        break;
      }
      case "forget":
        if (
          step.objection &&
          step.only?.includes("records") !== false &&
          !lawsLeft(draft.declared).includes("gdpr") &&
          db.keys.some(
            ({ person, category, keptBy }) =>
              person === step.who && category === "records" && keptBy !== null,
          )
        ) {
          draft.defects.add("OBJECTION-AFTER-LEAVING");
        }
        forget(draft, {
          person: step.who,
          only: step.only,
          reason: step.objection ? "objection" : "requested",
        });
        break;
      case "restrict": {
        const restriction: Restriction = {
          id: draft.nextId,
          person: step.who,
          category: step.only,
        };
        draft.nextId += 1;
        db.order += 1;
        db.restrictions.push(restriction);
        draft.ledger.push({ kind: "restriction", restriction });
        db.applied = draft.ledger.length;
        break;
      }
      case "lift": {
        const ids = db.restrictions.filter(({ person }) => person === step.who).map(({ id }) => id);
        db.order += 1;
        db.restrictions = db.restrictions.filter(({ id }) => !ids.includes(id));
        draft.ledger.push({ kind: "lift", ids });
        db.applied = draft.ledger.length;
        break;
      }
      case "redact": {
        const reached = redactable(state, step.who);
        const { text } = reached[step.nth % reached.length] as Value;
        redact(draft, text);
        // It rebuilds the read models.
        project(draft);
        draft.ledger.push({ kind: "redaction", text });
        db.applied = draft.ledger.length;
        break;
      }
      case "deploy": {
        const held = step.over === undefined ? undefined : replaced(draft, step.over);
        draft.declared = { ...draft.declared, ...step.change };
        start(draft, held, step.over);
        break;
      }
      case "accept": {
        const own = draft.declared.address;
        const accepted = db.accepted as Accepted;
        const rules = rulesOf(draft.declared);
        const since = ruledSince(accepted, rules, draft.now);
        db.accepted = {
          rules,
          ruled: since,
          ruledBefore: ruledBefore([accepted], since),
          ...movedTo(accepted, own === null ? accepted.address : [own], draft.now),
        };
        draft.ledgerAccepted = db.accepted;
        break;
      }
      case "backUp":
        draft.copy = structuredClone(db);
        break;
      case "restore":
        draft.db = structuredClone(draft.copy as Database);
        start(draft);
        break;
      case "rebuild":
        // Projects what the events give, which is nothing of a value no key opens.
        if (step.readModel === "accounts") break;
        if (step.readModel === "histories") {
          rebuildHistories(draft);
          break;
        }
        for (const value of db.values) if (!opens(draft, value)) value.copiedUnder = "none";
        project(draft);
        break;
      case "wait":
      case "near":
        break;
    }
    converge(draft);
  });

/**
 * What a step the app refuses leaves: once its handler ran, the keys its events would be sealed
 * under, which were given before its transaction refused it.
 */
const refusedAt = (state: State, step: Step, now: number): After =>
  stepping(state, now, (draft) => {
    if (!isWrite(step)) return;
    if (!expectedOf(state).refuses(step.who)) {
      for (const category of writtenIn(state, step)) given(draft, step.who, category);
    }
    converge(draft);
  });

/**
 * What the app leaves of the step at `now`, taken or refused; `written` for one that writes values.
 */
export const after = (
  state: State,
  step: Step,
  now: number,
  written: Written = { event: "", texts: {} },
): After => (refuses(state, step) ? refusedAt(state, step, now) : taken(state, step, now, written));
