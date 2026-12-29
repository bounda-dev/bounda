import type { Category } from "./registry.ts";
import {
  type Basis,
  type Database,
  type Defect,
  FIELDS,
  type Forgetting,
  type History,
  isScheduling,
  isWrite,
  type Key,
  type Person,
  type ReadModel,
  type State,
  type Step,
  type Value,
} from "./state.ts";

// What the model says the app must still read, by each way, and what it must not.

export const opens = (state: Pick<State, "db">, value: Value): boolean =>
  value.under === "clear" || state.db.keys.some(({ id }) => id === value.under);

export const coverOf = (one: Forgetting, category: Category): "forgot" | "retained" | null => {
  if (one.categories.includes(category)) return "forgot";
  if (one.retained.includes(category)) return "retained";
  return one.whole ? "forgot" : null;
};

// The keys a read model's copy of a value takes to read: the column's, and that of the category it
// was copied from, where that is another.
export interface CopyKeys {
  readonly column: Key;
  readonly source: Key | null;
}

const isKept = ({ column, source }: CopyKeys): boolean =>
  column.keptBy !== null || (source !== null && source.keptBy !== null);

// Those of the copy in the table, `null` once either is gone.
export const liveCopy = ({ keys }: Pick<Database, "keys">, value: Value): CopyKeys | null => {
  const held = (id: unknown): Key | undefined => keys.find((key) => key.id === id);
  const column = held(value.copiedUnder ?? value.under);
  const source = value.copiedFrom === null ? null : held(value.copiedFrom);
  return column === undefined || source === undefined ? null : { column, source };
};

// Those of the copy a rebuild makes of what the event gives, `null` for none. The address goes to a
// column of `contact`: under the event's key where that is of `contact`, or else under the column's,
// which one forgotten since the event left none of.
export const rebuiltCopy = (
  db: Pick<Database, "keys" | "forgettings">,
  value: Value,
): CopyKeys | null => {
  if (value.copiedUnder === null) return liveCopy(db, value);
  const event = db.keys.find(({ id }) => id === value.under);
  if (event === undefined) return value.under === "clear" ? liveCopy(db, value) : null;
  if (event.category === "contact") return { column: event, source: null };
  const column = db.keys.find(({ id }) => id === value.copiedUnder);
  const forgotten = db.forgettings.some(
    (one) =>
      one.person === value.person &&
      one.order > value.order &&
      coverOf(one, "contact") === "forgot",
  );
  return column === undefined || forgotten ? null : { column, source: event };
};

// The categories of a read model's columns: a restriction of any hides its person's every row.
const COLUMNS: Readonly<Record<ReadModel, readonly Category[]>> = {
  entries: ["default", "invoices", "records", "contact"],
  accounts: ["invoices"],
  histories: ["invoices"],
  mirrors: ["invoices", "contact"],
};

// The key of what is made of an event's values in the category: the kept one, once an address moved
// there already kept beside one in force.
const keyOfMade = (db: State["db"], { event }: Value, category: Category): Key | undefined => {
  const keys = db.values
    .filter((value) => value.event === event && !value.redacted)
    .flatMap((value) => db.keys.filter((key) => key.id === value.under))
    .filter((key) => key.category === category);
  return keys.find(({ keptBy }) => keptBy !== null) ?? keys[0];
};

/**
 * What a rebuild leaves of a customer's history: what their invoices still give, under the key of
 * the first of them while it is kept, as each is added to a value read under it.
 */
export const historyRebuilt = ({ db }: Pick<State, "db">, person: Person): History | undefined => {
  let history: History | undefined;
  for (const value of db.values) {
    if (value.person !== person || value.field !== "taxId" || value.redacted) continue;
    const key = opens({ db }, value) ? keyOfMade(db, value, "invoices") : undefined;
    if (key !== undefined) history = historyWith({ db }, history, value.text, key.id);
  }
  return history;
};

/**
 * The history with the tax id of one more invoice, whose event is under the key.
 */
export const historyWith = (
  { db }: Pick<State, "db">,
  history: History | undefined,
  text: string,
  under: number,
): History => {
  const key = db.keys.find(({ id }) => id === history?.under);
  return {
    texts: [...(key === undefined ? [] : (history?.texts ?? [])), text],
    under: key !== undefined && key.keptBy !== null ? key.id : under,
  };
};

// The fields of the entries a query finds them by.
export type Searched = "email" | "taxId";

export interface ExpectedRows {
  // What the query answers, and what it may besides.
  readonly must: readonly string[];
  readonly may: readonly string[];
}

/**
 * What the app must still read, by any way, and what it must not.
 */
export interface Expected {
  // Opened by the export, and by a query on any basis.
  readonly held: ReadonlySet<string>;
  // Handed to the process by the last step.
  readonly handed: readonly string[];
  // Opened by a command, which no basis was named for.
  readonly inForce: ReadonlySet<string>;
  // The read models' copies of what its event no longer opens, kept in the category of the column
  // until the next rebuild, which projects what the event gives, and what a history short of what
  // one would give holds.
  readonly stale: ReadonlySet<string>;
  // What the next rebuild projects again, or under other keys: the read model's copy went with the
  // category of the column, or with the one it was copied from, and the event's value moved since.
  readonly regained: ReadonlySet<string>;
  // What it leaves out, though the event still opens: the event's value left the column's category.
  readonly lost: ReadonlySet<string>;
  // In a field no mark reached yet.
  readonly clear: ReadonlySet<string>;
  // Every value an event was written with that the entries are searched by.
  readonly searched: readonly { readonly by: Searched; readonly text: string }[];
  // What waits to run, or failed, holds them.
  readonly reminded: ReadonlySet<string>;
  // Whose history is not the one a rebuild would leave, for the one key it is under.
  readonly short: ReadonlySet<Person>;
  rows(readModel: ReadModel, basis: Basis): ExpectedRows;
  /**
   * Whether a command on the person is refused before it runs.
   */
  refuses(person: Person): boolean;
}

/**
 * @param into - The defects whose promise is expected kept all the same.
 */
export const expectedOf = ({ db, handed }: State, into: readonly Defect[] = []): Expected => {
  const read = db.values.filter((value) => !value.redacted);
  const opened = read.filter((value) => opens({ db }, value));
  const texts = (values: readonly Value[]) => new Set(values.map(({ text }) => text));
  // Each with its copy in the table, and the one a rebuild would leave.
  const copies = new Map(
    read.map((value) => [value, { live: liveCopy(db, value), rebuilt: rebuiltCopy(db, value) }]),
  );
  const live = (value: Value): CopyKeys | null => copies.get(value)?.live ?? null;
  const rebuilt = (value: Value): CopyKeys | null => copies.get(value)?.rebuilt ?? null;
  // Made again, or no longer read as it was, on no basis or on one.
  const regains = (value: Value): boolean => {
    const [now, then] = [live(value), rebuilt(value)];
    return then !== null && (now === null || isKept(now) !== isKept(then));
  };
  const restricted = new Map<Person, Set<Category | "whole">>();
  for (const { person, category } of db.restrictions) {
    restricted.set(person, (restricted.get(person) ?? new Set()).add(category ?? "whole"));
  }
  const covered = (person: Person, categories: readonly Category[]): boolean => {
    const held = restricted.get(person);
    return held !== undefined && ["whole" as const, ...categories].some((name) => held.has(name));
  };
  // A history whose key is gone reads as none.
  const heldHistory = (history: History | undefined): History | undefined =>
    db.keys.some(({ id }) => id === history?.under) ? history : undefined;
  const short = new Set(
    (Object.keys(db.histories) as Person[]).filter(
      (person) =>
        JSON.stringify(heldHistory(db.histories[person])) !==
        JSON.stringify(historyRebuilt({ db }, person)),
    ),
  );
  const histories = (basis: Basis): ExpectedRows => {
    const shown = (person: Person, history: History | undefined): readonly string[] => {
      const key = db.keys.find(({ id }) => id === history?.under);
      if (history === undefined || key === undefined) return [];
      if (basis === "legal-claims") return history.texts;
      const hidden = covered(person, COLUMNS.histories) || (basis === null && key.keptBy !== null);
      return hidden ? [] : history.texts;
    };
    const must: string[] = [];
    const may: string[] = [];
    for (const person of Object.keys(db.histories) as Person[]) {
      const again = shown(person, historyRebuilt({ db }, person));
      if (short.has(person) && !into.includes("PD19")) {
        may.push(...shown(person, db.histories[person]), ...again);
      } else {
        must.push(...again);
      }
    }
    return { must, may };
  };
  const inAccounts = new Set(
    Object.values(db.accounts).flatMap(({ first, last }) => [first, last]),
  );
  const rows: Expected["rows"] = (readModel, basis) => {
    if (readModel === "histories") return histories(basis);
    // What is copied to someone else's row also goes with them, so no copy has to be read: only
    // never one of what is not to be. A restriction of one person hides no row of another's.
    if (readModel === "mirrors") {
      const read = opened.filter(({ field, kept }) => field === "taxId" && (basis || !kept));
      return { must: [], may: [...texts(read)] };
    }
    const copied = read.filter(
      (value) => live(value) !== null && (readModel === "entries" || inAccounts.has(value.text)),
    );
    const rowOf = (value: Value) => (readModel === "entries" ? value.event : value.person);
    // A restriction the person asked for hides every value of their rows.
    const hidden = new Set(
      copied
        .filter((value) => {
          return basis !== "legal-claims" && covered(value.person, COLUMNS[readModel]);
        })
        .map(rowOf),
    );
    // What a forgetting kept hides itself alone, whatever else its row holds.
    const shown = copied.filter(
      (value) => !hidden.has(rowOf(value)) && (basis !== null || !isKept(live(value) as CopyKeys)),
    );
    // A redaction rebuilds the read model on its own.
    const again = read.filter(
      (value) =>
        readModel === "entries" &&
        regains(value) &&
        !hidden.has(rowOf(value)) &&
        (basis === "legal-claims" || !covered(value.person, COLUMNS[readModel])) &&
        (basis !== null || !isKept(rebuilt(value) as CopyKeys)),
    );
    return {
      must: [...texts(shown.filter((value) => opened.includes(value)))],
      may: [...texts([...shown.filter((value) => !opened.includes(value)), ...again])],
    };
  };
  return {
    held: new Set([
      ...texts(opened.filter(({ under }) => under !== "clear")),
      ...db.followed
        .filter(({ under, from }) =>
          [under, ...(from === null ? [] : [from])].every((key) =>
            db.keys.some(({ id }) => id === key),
          ),
        )
        .map(({ text }) => text),
    ]),
    handed,
    inForce: texts(opened.filter((value) => !value.kept)),
    stale: new Set([
      ...texts(read.filter((value) => !opened.includes(value) && live(value) !== null)),
      ...[...short]
        .flatMap((person) => heldHistory(db.histories[person])?.texts ?? [])
        .filter((text) => !opened.some((value) => value.text === text)),
    ]),
    regained: texts(read.filter(regains)),
    lost: texts(opened.filter((value) => live(value) !== null && rebuilt(value) === null)),
    clear: texts(read.filter(({ under }) => under === "clear")),
    searched: db.values.flatMap(({ field, text }) =>
      field === "email" || field === "taxId" ? [{ by: field, text }] : [],
    ),
    reminded: new Set(db.reminders.flatMap(({ values }) => values.map(({ text }) => text))),
    short,
    rows,
    // For what the customer's events hold of a category restricted.
    refuses: (person) =>
      covered(
        person,
        opened.flatMap((value) => {
          const key = db.keys.find(({ id }) => id === value.under);
          return value.person === person && key?.keptBy === null ? [key.category] : [];
        }),
      ),
  };
};

/**
 * Whether the app refuses the step, for a restriction: of what the customer's events hold, of what
 * it would write, or of the customer as a whole, which alone refuses one only scheduled.
 */
export const refuses = (state: State, step: Step): boolean => {
  if (!isWrite(step)) return false;
  const { who } = step;
  const held = state.db.restrictions.filter(({ person }) => person === who);
  if (held.some(({ category }) => category === null)) return true;
  if (isScheduling(step)) return false;
  if (expectedOf(state).refuses(who)) return true;
  const written = writtenIn(state, step);
  return held.some(({ category }) => category !== null && written.includes(category));
};

/**
 * The categories a step writes a value in.
 */
export const writtenIn = ({ declared }: State, step: Step): readonly Category[] =>
  step.do in FIELDS
    ? Object.values(FIELDS[step.do as keyof typeof FIELDS].fields).flatMap((category) =>
        category !== "address" ? [category] : declared.address === null ? [] : [declared.address],
      )
    : [];

/**
 * The values of the person a redaction still reaches, in a field the code marks.
 */
export const redactable = (state: State, person: Person): readonly Value[] =>
  state.db.values.filter(
    (value) =>
      value.person === person &&
      !value.redacted &&
      opens(state, value) &&
      (value.field !== "address" || state.declared.address !== null),
  );
