import { isInForceKey, isRetainedKey } from "../../adapter/storage/restricted-persons.ts";
import type { StoredPersonalField } from "../../adapter/storage/sealed-fields.ts";
import type { Table, Where } from "../../adapter/storage/table.ts";
import { sameValueText } from "../shared/value-search.ts";
import { fromText, sourcesIn } from "./copied-from.ts";
import type { SealedLayout } from "./sealed-rows.ts";

type Row = Record<string, unknown>;

// Two lists of them, and a cursor, stay within the hundred parameters a Durable Object's SQLite
// binds to one statement.
const VALUES_PER_STATEMENT = 45;
const ROWS_PER_PAGE = 1_000;

export interface WithStoredMarksArgs {
  readonly layout: SealedLayout;
  // The adapter's table, on the stored fields.
  readonly table: Pick<Table<Row>, "findMany">;
  readonly rows: readonly Row[];
}

export interface WithStoredMarksFunction {
  (args: WithStoredMarksArgs): Promise<readonly Row[]>;
}

// The key a value is under and whom it was copied from, each as its hidden field holds it.
interface Marks {
  readonly key: unknown;
  readonly from: unknown;
}

const isThere = (value: unknown): boolean => value !== undefined && value !== null;

const chunksOf = <T>(all: readonly T[], size: number): readonly (readonly T[])[] =>
  Array.from({ length: Math.ceil(all.length / size) }, (_, index) =>
    all.slice(index * size, (index + 1) * size),
  );

const distinct = (values: readonly unknown[]): readonly unknown[] => [
  ...new Map(values.map((value) => [sameValueText(value), value])).values(),
];

// One in force tells more than one kept, and that more than one gone.
const rankOf = (key: unknown): number => (isInForceKey(key) ? 2 : isRetainedKey(key) ? 1 : 0);

// What several rows of one person that hold the same value say of it. What they said themselves is
// no copy, and one the driver wrote says nothing until it is settled.
const together = (one: Marks, other: Marks): Marks => {
  if (!isThere(one.key)) return other;
  if (!isThere(other.key)) return one;
  const sources = [one, other].map(({ from }) => sourcesIn(from));
  return {
    key: rankOf(other.key) > rankOf(one.key) ? other.key : one.key,
    from: sources.some((of) => of.length === 0)
      ? null
      : fromText([...new Map(sources.flat().map((of) => [sameValueText(of), of])).values()]),
  };
};

// The rows a projection's own SQL answered, each value in the clear with the key it is under and
// whom it was copied from, read of the table where the statement did not answer both: a copy of it
// goes by them. Found by the row's primary key, or else by whom the row names and the value it
// shows. The `fromField` stays `undefined` where neither finds it, as of a value the SQL made.
export const withStoredMarks: WithStoredMarksFunction = async ({ layout, table, rows }) => {
  const { person, primaryKey } = layout;
  if (person === null) return rows;
  const clear = layout.personal.filter(({ sealed }) => !sealed);
  const isUnmarked = (row: Row, { field, keyField, fromField }: StoredPersonalField): boolean =>
    typeof row[person] === "string" &&
    isThere(row[field]) &&
    !(isThere(row[keyField]) && isThere(row[fromField]));
  const unmarked = rows.filter((row) => clear.some((field) => isUnmarked(row, field)));
  if (unmarked.length === 0) return rows;

  const byKey = new Map<string, Row>();
  const ids = distinct(unmarked.map((row) => row[primaryKey]).filter(isThere));
  for (const chunk of chunksOf(ids, VALUES_PER_STATEMENT)) {
    for (const stored of await table.findMany({ where: { [primaryKey]: { in: chunk } } })) {
      byKey.set(sameValueText(stored[primaryKey]), stored);
    }
  }
  // An answer may show beside a row's primary key what another holds.
  const isStoredIn = (stored: Row | undefined, row: Row, field: string): stored is Row =>
    stored !== undefined &&
    stored[person] === row[person] &&
    sameValueText(stored[field]) === sameValueText(row[field]);

  const byValue = new Map<string, Marks>();
  // By value and source, whether a row found has a key too. One without is what the driver wrote
  // over a copy, and its source is of what was there.
  const sourced = new Map<string, boolean>();
  const shown = (row: Row, { field }: StoredPersonalField): string =>
    sameValueText([field, row[person], row[field]]);
  const lookUp = async (field: StoredPersonalField, where: Where<Row>): Promise<void> => {
    let after: unknown;
    for (;;) {
      const page = await table.findMany({
        where: after === undefined ? where : { ...where, [primaryKey]: { gt: after } },
        orderBy: { field: primaryKey, direction: "asc" },
        limit: ROWS_PER_PAGE,
      });
      for (const stored of page) {
        const marks = { key: stored[field.keyField], from: stored[field.fromField] };
        const source = sameValueText([shown(stored, field), marks.from]);
        sourced.set(source, sourced.get(source) === true || isThere(marks.key));
        const known = byValue.get(shown(stored, field));
        byValue.set(shown(stored, field), known === undefined ? marks : together(known, marks));
      }
      if (page.length < ROWS_PER_PAGE) return;
      after = page.at(-1)?.[primaryKey];
    }
  };
  for (const field of clear) {
    const sought = unmarked.filter(
      (row) =>
        isUnmarked(row, field) &&
        !isStoredIn(byKey.get(sameValueText(row[primaryKey])), row, field.field),
    );
    // The driver may have written either in another form than the runtime does, which reads the same
    // and is no equal text to the database.
    const byPersonAlone = field.definition.type === "json" || field.definition.type === "date";
    const values = distinct(sought.map((row) => row[field.field]));
    for (const chunk of byPersonAlone ? [values] : chunksOf(values, VALUES_PER_STATEMENT)) {
      const texts = new Set(chunk.map(sameValueText));
      const persons = distinct(
        sought
          .filter((row) => texts.has(sameValueText(row[field.field])))
          .map((row) => row[person]),
      );
      for (const named of chunksOf(persons, VALUES_PER_STATEMENT)) {
        await lookUp(field, {
          [person]: { in: named },
          ...(byPersonAlone ? {} : { [field.field]: { in: chunk } }),
        });
      }
    }
  }

  const marksOf = (row: Row, field: StoredPersonalField): Marks | undefined => {
    const stored = byKey.get(sameValueText(row[primaryKey]));
    return isStoredIn(stored, row, field.field)
      ? { key: stored[field.keyField], from: stored[field.fromField] }
      : byValue.get(shown(row, field));
  };
  return rows.map((row) => {
    const marks = clear.flatMap((field) => {
      const found = isUnmarked(row, field) ? marksOf(row, field) : undefined;
      const answered = row[field.fromField];
      const isLeftOver = sourced.get(sameValueText([shown(row, field), answered])) === false;
      return found === undefined
        ? []
        : [
            [field.keyField, row[field.keyField] ?? found.key ?? null],
            [field.fromField, (isLeftOver ? undefined : answered) ?? found.from ?? null],
          ];
    });
    return marks.length === 0 ? row : { ...row, ...Object.fromEntries(marks) };
  });
};
