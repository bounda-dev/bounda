import {
  coverOf,
  expectedOf,
  historyRebuilt,
  historyWith,
  loses,
  opens,
  redactable,
  refuses,
  regains,
  writtenIn,
} from "./expected.ts";
import type { Category, Declaration } from "./registry.ts";
import {
  type Accepted,
  CATEGORIES,
  DAY_MS,
  type Database,
  type Defect,
  type Entry,
  endOf,
  FIELDS,
  type Forgetting,
  isWrite,
  type Key,
  keepsLess,
  type Person,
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
        accepted: null,
        applied: 0,
      },
      ledger: [],
      ledgerAccepted: null,
      undone: [],
      copy: null,
      nextId: 1,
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

// What a start accepts by itself: what keeps as much or more, and what no data is held of.
const settle = (draft: Draft): void => {
  const { db, ledgerAccepted } = draft;
  const declared = rulesOf(draft.declared);
  const own = draft.declared.address;
  const behind = db.accepted === null ? null : ledgerAccepted;
  const ruled = behind?.rules ?? db.accepted?.rules;
  const holds = (name: Category): boolean =>
    name === "default" ? db.order > 0 : db.keys.some((key) => key.category === name);
  const rules = Object.fromEntries(
    CATEGORIES.map((name) => [
      name,
      ruled === undefined || !holds(name) ? declared[name] : widest(ruled[name], declared[name]),
    ]),
  ) as unknown as Rules;
  // A copy that holds the address in its own category alone has no value elsewhere.
  const inCopy = db.accepted?.address ?? null;
  const settled = inCopy !== null && inCopy.length === 1 && inCopy[0] === own;
  const known = settled || behind === null ? db.accepted : behind;
  const address = known?.address ?? null;
  if (settled) {
    draft.undone = [...draft.undone, ...(behind?.address ?? []).filter((name) => name !== own)];
  } else if (own !== null) {
    const waited = draft.undone.some(
      (name) => name !== own && holds(name) && keepsLess(declared[own], rules[name]),
    );
    if (waited) draft.defects.add("PD30");
    else draft.undone = [];
  }
  const next =
    own === null
      ? address
      : [
          ...(address ?? []).filter(
            (name) => name !== own && holds(name) && keepsLess(declared[own], rules[name]),
          ),
          own,
        ];
  const same = known !== null && next?.join() === address?.join();
  db.accepted = {
    rules,
    ruled: ruledSince(behind ?? db.accepted, rules, draft.now),
    address: next,
    since: same ? known.since : draft.now,
  };
  draft.ledgerAccepted = db.accepted;
};

// The rules that keep a category, each alone enough: what the code declares, what the database
// accepted, and those of the category the address waits to move to.
const keptUnder = (draft: Draft, category: Category): readonly Rule[] => {
  const declared = rulesOf(draft.declared);
  const { rules, address } = draft.db.accepted as Accepted;
  const own = draft.declared.address;
  const into =
    own !== null && own !== category && address?.includes(category) === true ? own : null;
  return [category, ...(into === null ? [] : [into])].flatMap((name) => [
    declared[name],
    rules[name],
  ]);
};

const outlives = (draft: Draft, category: Category, reason: Reason): boolean =>
  keptUnder(draft, category).some((rule) =>
    reason === "objection" ? rule.objection : rule.request,
  );

const kept = (draft: Draft, category: Category, from: number): number =>
  Math.max(...keptUnder(draft, category).map((rule) => endOf(from, rule)));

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
  // A ledger's entry: when it was asked for, and the keys it names, which are all it may reach.
  readonly named?: readonly number[];
  readonly at?: number;
}

const covers = (draft: Draft, { person, only, keys, reason, named }: Forget): readonly Key[] =>
  draft.db.keys.filter((key) => {
    if (key.person !== person || named?.includes(key.id) === false) return false;
    if (keys !== undefined) return keys.includes(key.id);
    if (only !== null && !only.includes(key.category)) return false;
    // An objection ends what an earlier forgetting kept of what it reaches.
    const ended =
      reason === "objection" &&
      key.category === "records" &&
      draft.declared.records.exempt &&
      !outlives(draft, key.category, reason);
    return key.keptBy === null || ended;
  });

const forget = (draft: Draft, asked: Forget): void => {
  const { db, now } = draft;
  const { person, only, keys, reason, at = now } = asked;
  const covered = covers(draft, asked);
  if (asked.named === undefined) {
    const categories =
      keys === undefined
        ? only
        : covered.filter(({ keptBy }) => keptBy === null).map(({ category }) => category);
    draft.ledger.push({
      kind: "forgetting",
      person,
      only: categories,
      reason,
      at,
      keys: covered.map(({ id }) => id),
    });
    db.applied = draft.ledger.length;
  }
  db.order += 1;
  const order = db.order;
  const gone = new Set<Category>();
  for (const key of covered) {
    const from = db.activity[person].last ?? now;
    if (keys === undefined && outlives(draft, key.category, reason)) {
      if (kept(draft, key.category, from) > now) {
        key.keptBy = order;
        key.lastActive = from;
        for (const value of db.values) if (value.under === key.id) value.kept = true;
        continue;
      }
    }
    if (key.keptBy === null || keys === undefined) gone.add(key.category);
    db.keys = db.keys.filter((held) => held !== key);
  }
  const left = db.keys.filter((key) => key.person === person);
  const holding = new Set(left.filter((key) => key.keptBy === null).map((key) => key.category));
  const keeping = new Set(left.filter((key) => key.keptBy !== null).map((key) => key.category));
  const named = keys === undefined ? (only ?? CATEGORIES) : [...gone];
  const whole = keys === undefined && only === null && holding.size === 0;
  db.forgettings.push({
    order,
    person,
    whole,
    categories: named.filter(
      (name) => gone.has(name) || (!keeping.has(name) && !holding.has(name)),
    ),
    retained: keys === undefined ? named.filter((name) => keeping.has(name)) : [],
    at,
    reason,
    keys: covered.map(({ id }) => id),
  });
  if (whole) db.activity[person].forgotten = true;
  // What waits to run or failed goes with any of the keys its payload is sealed under.
  db.reminders = db.reminders.filter(({ values }) =>
    values.every(({ under }) => keyOf(draft, under)?.keptBy === null),
  );
};

// Whether the app's retention ended of a person as a whole.
const idle = (draft: Draft, person: Person): boolean => {
  const { last, forgotten } = draft.db.activity[person];
  return (
    draft.declared.idle !== null &&
    last !== null &&
    !forgotten &&
    !draft.db.restrictions.some((one) => one.person === person) &&
    kept(draft, "default", last) <= draft.now
  );
};

// Whether the retention of a key ended, or what a forgetting kept it for.
const ended = (draft: Draft, { person, category, lastActive, keptBy }: Key): boolean =>
  !restricted(draft, person, category) &&
  ((category !== "default" &&
    lastActive !== null &&
    kept(draft, category, lastActive) <= draft.now) ||
    (keptBy !== null && !outlives(draft, category, "requested")));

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
const move = (draft: Draft): void => {
  const { db } = draft;
  const own = draft.declared.address;
  if (own === null) return;
  const { rules, ruled, address, since } = db.accepted as Accepted;
  const declared = rulesOf(draft.declared)[own];
  for (const value of db.values) {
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

const converge = (draft: Draft): void => {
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
    if (loses(db, value)) value.copiedUnder = "none";
    else if (regains(db, value)) value.copiedUnder = value.under as number;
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

const reconcile = (draft: Draft): void => {
  const { db, ledger } = draft;
  const expired = new Set<Person>();
  // Who was forgotten again here, whose later retentions the app leaves to its sweep, and of whom
  // it left one so.
  const again = new Set<Person>();
  const left = new Set<Person>();
  for (const entry of ledger.slice(db.applied)) {
    switch (entry.kind) {
      case "forgetting": {
        const { person, only, reason, keys, at } = entry;
        const asked = { person, only, reason, named: keys, at };
        if (reason !== "retention") {
          if (covers(draft, asked).length > 0) {
            if (only === null && left.has(person)) draft.defects.add("PD29");
            forget(draft, asked);
            again.add(person);
          }
        } else if (only === null) {
          if (idle(draft, person)) {
            forget(draft, asked);
            if (again.has(person)) left.add(person);
            again.add(person);
            expired.add(person);
          }
        } else {
          const due = db.keys.filter((key) => keys.includes(key.id) && ended(draft, key));
          if (due.length > 0) {
            forget(draft, { ...asked, keys: due.map(({ id }) => id) });
            if (again.has(person)) left.add(person);
            again.add(person);
            expired.add(person);
          }
        }
        break;
      }
      case "redaction":
        redact(draft, entry.text);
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
  if (db.restrictions.some(({ person }) => expired.has(person))) {
    draft.defects.add("PD24");
  }
};

const start = (draft: Draft): void => {
  settle(draft);
  reconcile(draft);
  converge(draft);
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

const stepping = (state: State, now: number, work: (draft: Draft) => void): After => {
  const draft: Draft = {
    ...structuredClone(state),
    now,
    defects: new Set(),
    redacted: false,
  } as Draft;
  remind(draft);
  work(draft);
  if (draft.redacted) rebuildHistories(draft);
  // Those a copy restored has yet to run.
  remind(draft);
  const { now: _, redacted: __, defects, ...after } = draft;
  return { state: after, defects };
};

const write = (draft: Draft, step: Write, written: Written): void => {
  const { db, now } = draft;
  const { who } = step;
  if (step.do === "remind") {
    const under = (category: Category) => given(draft, who, category).id;
    db.reminders.push({
      person: who,
      at: now + DAY_MS / 2,
      ran: false,
      values: [
        { text: written.texts.email as string, under: under("contact") },
        { text: written.texts.taxId as string, under: under("invoices") },
      ],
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
        under: category === null ? "clear" : given(draft, who, category).id,
        copiedUnder: field === "address" ? copied : null,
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

// What was read in the database a copy replaces, moved since the copy, and is read no more.
const movedAndLost = (replaced: State, draft: Draft): readonly Value[] =>
  draft.db.values.filter((value) => {
    if (value.field !== "address" || value.redacted || opens(draft, value)) return false;
    const was = replaced.db.values.find(({ text }) => text === value.text);
    const copied = draft.copy?.values.find(({ text }) => text === value.text);
    return (
      was !== undefined && !was.redacted && opens(replaced, was) && was.under !== copied?.under
    );
  });

const taken = (state: State, step: Step, now: number, written: Written): After =>
  stepping(state, now, (draft) => {
    const { db } = draft;
    switch (step.do) {
      case "register":
      case "invoice":
      case "file":
      case "visit":
      case "remind": {
        write(draft, step, written);
        break;
      }
      case "forget":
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
      case "deploy":
        draft.declared = { ...draft.declared, ...step.change };
        start(draft);
        break;
      case "accept": {
        const own = draft.declared.address;
        const accepted = db.accepted as Accepted;
        const rules = rulesOf(draft.declared);
        db.accepted = {
          rules,
          ruled: ruledSince(accepted, rules, draft.now),
          address: own === null ? accepted.address : [own],
          since: draft.now,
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
        for (const value of movedAndLost(state, draft)) {
          draft.defects.add("PD23");
          value.under = given(draft, value.person, draft.declared.address as Category).id;
        }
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
