import { expectedOf, opens, redactable, refuses, writtenIn } from "./expected.ts";
import type { Category, Declaration } from "./registry.ts";
import {
  type Accepted,
  CATEGORIES,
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
        accepted: null,
        applied: 0,
      },
      ledger: [],
      ledgerAccepted: null,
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
  };
  draft.nextId += 1;
  draft.db.keys.push(key);
  return key;
};

// What a start accepts by itself: what keeps as much or more, and what no data is held of.
const settle = (draft: Draft): void => {
  const { db, ledgerAccepted } = draft;
  const declared = rulesOf(draft.declared);
  const own = draft.declared.address;
  const behind = db.accepted === null ? null : ledgerAccepted;
  const known = behind?.rules ?? db.accepted?.rules;
  const holds = (name: Category): boolean =>
    name === "default" ? db.order > 0 : db.keys.some((key) => key.category === name);
  const rules = Object.fromEntries(
    CATEGORIES.map((name) => [
      name,
      known === undefined || !holds(name) ? declared[name] : widest(known[name], declared[name]),
    ]),
  ) as unknown as Rules;
  // A copy that holds the address in its own category alone has no value elsewhere.
  const inCopy = db.accepted?.address ?? null;
  const settled = inCopy !== null && inCopy.length === 1 && inCopy[0] === own;
  const address = settled ? inCopy : (behind?.address ?? inCopy);
  db.accepted = {
    rules,
    address:
      own === null
        ? address
        : [
            ...(address ?? []).filter(
              (name) => name !== own && holds(name) && keepsLess(declared[own], rules[name]),
            ),
            own,
          ],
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
  // The keys a ledger's entry names, which are all it may reach.
  readonly named?: readonly number[];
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
  const { person, only, keys, reason } = asked;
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
  });
  if (whole) db.activity[person].forgotten = true;
  // What waits to run or failed goes with any of the keys its payload is sealed under.
  db.reminders = db.reminders.filter(({ values }) =>
    values.every(({ under }) => keyOf(draft, under)?.keptBy === null),
  );
};

const sweep = (draft: Draft): boolean => {
  const { db, now } = draft;
  for (const person of ["ana", "bo"] as const) {
    const { last, forgotten } = db.activity[person];
    if (
      draft.declared.idle !== null &&
      last !== null &&
      !forgotten &&
      !db.restrictions.some((one) => one.person === person) &&
      kept(draft, "default", last) <= now
    ) {
      forget(draft, { person, only: null, reason: "retention" });
      return true;
    }
  }
  const due = db.keys.find(
    (key) =>
      !restricted(draft, key.person, key.category) &&
      ((key.category !== "default" &&
        key.lastActive !== null &&
        kept(draft, key.category, key.lastActive) <= now) ||
        (key.keptBy !== null && !outlives(draft, key.category, "requested"))),
  );
  if (due === undefined) return false;
  if (db.restrictions.some((one) => one.person === due.person)) {
    draft.defects.add("restriction holds other retentions");
  }
  forget(draft, { person: due.person, only: null, keys: [due.id], reason: "retention" });
  return true;
};

const coverOf = (one: Forgetting, category: Category): "forgot" | "retained" | null => {
  if (one.retained.includes(category)) return "retained";
  return one.whole || one.categories.includes(category) ? "forgot" : null;
};

// Seals the address where the code marks it: in the clear until then, or in another category,
// where it stays while the move waits.
const move = (draft: Draft): void => {
  const { db } = draft;
  const own = draft.declared.address;
  if (own === null) return;
  const { rules, address } = db.accepted as Accepted;
  const declared = rulesOf(draft.declared)[own];
  for (const value of db.values) {
    if (value.field !== "address" || value.under === null || value.redacted) continue;
    const from = value.under === "clear" ? null : keyOf(draft, value.under);
    if (from === undefined || from?.category === own) continue;
    const less = from !== null && keepsLess(declared, rules[from.category]);
    if (less && address?.includes(from.category) === true) continue;
    const last = db.forgettings
      .filter(({ order, person }) => order > value.order && person === value.person)
      .findLast((one) => coverOf(one, own) !== null);
    if (last === undefined) {
      if (from !== null && from.keptBy !== null) draft.defects.add("kept data moved in force");
      value.under = given(draft, value.person, own).id;
      continue;
    }
    const latest = db.keys
      .filter(
        (key) =>
          key.person === value.person &&
          key.category === own &&
          key.keptBy !== null &&
          key.keptBy <= last.order,
      )
      .at(-1);
    if (coverOf(last, own) === "retained" && latest !== undefined) {
      draft.defects.add("PD1");
      value.under = latest.id;
      value.kept = true;
      continue;
    }
    // Nothing accepted it: the value stays where it was kept, or in force.
    if (from !== null && !less) {
      draft.defects.add("PD18");
      continue;
    }
    value.under = null;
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

const redact = (draft: Draft, text: string): void => {
  const value = draft.db.values.find((one) => one.text === text);
  if (value === undefined) return;
  draft.db.order += 1;
  value.redacted = true;
};

const reconcile = (draft: Draft): void => {
  const { db, ledger } = draft;
  for (const entry of ledger.slice(db.applied)) {
    switch (entry.kind) {
      case "forgetting": {
        const { person, only, reason, keys } = entry;
        if (only?.length === 0) break;
        const asked = { person, only, reason, named: keys };
        // The sweep that follows forgets anew what the retention would.
        if (reason === "retention" || covers(draft, asked).length === 0) break;
        forget(draft, asked);
        break;
      }
      case "redaction":
        redact(draft, entry.text);
        break;
      case "restriction":
        db.restrictions.push(entry.restriction);
        break;
      case "lift":
        db.restrictions = db.restrictions.filter(({ id }) => !entry.ids.includes(id));
        break;
    }
  }
  db.applied = ledger.length;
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

const stepping = (state: State, now: number, work: (draft: Draft) => void): After => {
  const draft: Draft = { ...structuredClone(state), now, defects: new Set() } as Draft;
  work(draft);
  const { now: _, defects, ...after } = draft;
  return { state: after, defects };
};

const write = (draft: Draft, step: Write, written: Written): void => {
  const { db, now } = draft;
  const { who } = step;
  if (step.do === "remind") {
    const under = (category: Category) => given(draft, who, category).id;
    db.reminders.push({
      person: who,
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
    if (step.do === "invoice") db.accounts[who] ??= written.texts.taxId as string;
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
      case "remind": {
        if (step.do === "visit") {
          // The account is read and written whole: what it holds of a kept category would move to
          // the key in force.
          const taxId = db.values.find(({ text }) => text === db.accounts[step.who]);
          if (taxId !== undefined && keyOf(draft, taxId.under)?.keptBy != null) {
            draft.defects.add("PD2");
          }
        }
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
        db.accepted = {
          rules: rulesOf(draft.declared),
          address: own === null ? accepted.address : [own],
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
        for (const value of db.values) if (!opens(draft, value)) value.copiedUnder = "none";
        break;
      case "wait":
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
