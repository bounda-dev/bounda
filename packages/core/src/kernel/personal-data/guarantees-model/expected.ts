import type { Category } from "./registry.ts";
import {
  type Basis,
  type Database,
  FIELDS,
  type Forgetting,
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

// Whether a rebuild projects the value where the read model holds no copy of it any more: a column
// takes what an event holds in its own category under the event's key. The address goes to one of
// `contact`.
export const regains = ({ keys }: Pick<State["db"], "keys">, value: Value): boolean =>
  value.copiedUnder !== null &&
  !keys.some(({ id }) => id === value.copiedUnder) &&
  keys.some(({ id, category }) => id === value.under && category === "contact");

export const coverOf = (one: Forgetting, category: Category): "forgot" | "retained" | null => {
  if (one.categories.includes(category)) return "forgot";
  if (one.retained.includes(category)) return "retained";
  return one.whole ? "forgot" : null;
};

// Whether a rebuild leaves out the value the read model holds a copy of: its event holds it in
// another category again, and the column's was forgotten since the event.
export const loses = ({ keys, forgettings }: Database, value: Value): boolean =>
  keys.some(({ id }) => id === value.copiedUnder) &&
  !keys.some(({ id, category }) => id === value.under && category === "contact") &&
  forgettings.some(
    (one) =>
      one.person === value.person &&
      one.order > value.order &&
      coverOf(one, "contact") === "forgot",
  );

// The categories of a read model's columns: a restriction of any hides its person's every row.
const COLUMNS: Readonly<Record<ReadModel, readonly Category[]>> = {
  entries: ["default", "invoices", "records", "contact"],
  accounts: ["invoices"],
};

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
  // Opened by a command, which no basis was named for.
  readonly inForce: ReadonlySet<string>;
  // The read models' copies of what its event no longer opens, kept in the category of the column
  // until the next rebuild, which projects what the event gives.
  readonly stale: ReadonlySet<string>;
  // What the next rebuild projects again: the read model's copy went with the category of the
  // column, and the event's value moved there since.
  readonly regained: ReadonlySet<string>;
  // What it leaves out, though the event still opens: the event's value left the column's category.
  readonly lost: ReadonlySet<string>;
  // In a field no mark reached yet.
  readonly clear: ReadonlySet<string>;
  // Every email an event was written with, for a search by it.
  readonly emails: readonly { readonly text: string; readonly held: boolean }[];
  // What waits to run, or failed, holds them.
  readonly reminded: ReadonlySet<string>;
  rows(readModel: ReadModel, basis: Basis): ExpectedRows;
  /**
   * Whether a command on the person is refused before it runs.
   */
  refuses(person: Person): boolean;
}

export const expectedOf = ({ db }: State): Expected => {
  const read = db.values.filter((value) => !value.redacted);
  const opened = read.filter((value) => opens({ db }, value));
  const texts = (values: readonly Value[]) => new Set(values.map(({ text }) => text));
  const copyKey = ({ under, copiedUnder }: Value): Key | undefined =>
    db.keys.find(({ id }) => id === (copiedUnder ?? under));
  const restricted = new Map<Person, Set<Category | "whole">>();
  for (const { person, category } of db.restrictions) {
    restricted.set(person, (restricted.get(person) ?? new Set()).add(category ?? "whole"));
  }
  const covered = (person: Person, categories: readonly Category[]): boolean => {
    const held = restricted.get(person);
    return held !== undefined && ["whole" as const, ...categories].some((name) => held.has(name));
  };
  const rows: Expected["rows"] = (readModel, basis) => {
    const copied = read.filter(
      (value) =>
        copyKey(value) !== undefined &&
        (readModel === "entries" || Object.values(db.accounts).includes(value.text)),
    );
    const rowOf = (value: Value) => (readModel === "entries" ? value.event : value.person);
    // What hides a row hides every value of it.
    const hidden = new Set(
      copied
        .filter((value) => {
          const key = copyKey(value) as Key;
          if (basis === "legal-claims") return false;
          if (covered(value.person, COLUMNS[readModel])) return true;
          return basis === null && key.keptBy !== null;
        })
        .map(rowOf),
    );
    const shown = copied.filter((value) => !hidden.has(rowOf(value)));
    // A redaction rebuilds the read model on its own.
    const again = read.filter(
      (value) =>
        readModel === "entries" &&
        regains(db, value) &&
        !hidden.has(rowOf(value)) &&
        (basis === "legal-claims" || !covered(value.person, COLUMNS[readModel])) &&
        (basis !== null || !value.kept),
    );
    return {
      must: [...texts(shown.filter((value) => opened.includes(value)))],
      may: [...texts([...shown.filter((value) => !opened.includes(value)), ...again])],
    };
  };
  return {
    held: texts(opened.filter(({ under }) => under !== "clear")),
    inForce: texts(opened.filter((value) => !value.kept)),
    stale: texts(read.filter((value) => !opened.includes(value) && copyKey(value) !== undefined)),
    regained: texts(read.filter((value) => regains(db, value))),
    lost: texts(read.filter((value) => loses(db, value))),
    clear: texts(read.filter(({ under }) => under === "clear")),
    emails: db.values
      .filter(({ field }) => field === "email")
      .map((value) => ({ text: value.text, held: opened.includes(value) })),
    reminded: new Set(db.reminders.flatMap(({ values }) => values.map(({ text }) => text))),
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
  if (step.do === "remind") return false;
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
