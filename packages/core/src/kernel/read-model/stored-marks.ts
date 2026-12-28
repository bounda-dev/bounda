import type { Table } from "../../adapter/storage/table.ts";
import { sameValueText } from "../shared/value-search.ts";
import type { SealedLayout } from "./sealed-rows.ts";

type Row = Record<string, unknown>;

// Within the hundred parameters a Durable Object's SQLite binds to one statement.
const IDS_PER_STATEMENT = 90;

export interface WithStoredMarksArgs {
  readonly layout: SealedLayout;
  // The adapter's table, on the stored fields.
  readonly table: Pick<Table<Row>, "findMany">;
  readonly rows: readonly Row[];
}

export interface WithStoredMarksFunction {
  (args: WithStoredMarksArgs): Promise<readonly Row[]>;
}

const isThere = (value: unknown): boolean => value !== undefined && value !== null;

// The rows a projection's own SQL answered, each value in the clear with the key it is under and
// whom else it comes from, read of the table where the statement selected neither: a copy of it
// goes by both. A row without its primary key is told by whom it names and what it shows.
export const withStoredMarks: WithStoredMarksFunction = async ({ layout, table, rows }) => {
  const { person, primaryKey } = layout;
  if (person === null) return rows;
  const unmarkedIn = (row: Row) =>
    typeof row[person] !== "string"
      ? []
      : layout.personal.filter(
          ({ sealed, field, keyField, fromField }) =>
            !sealed && isThere(row[field]) && !(keyField in row && fromField in row),
        );
  const unmarked = rows.filter((row) => unmarkedIn(row).length > 0);
  if (unmarked.length === 0) return rows;
  const storedBy = async (by: string, of: readonly Row[]): Promise<readonly Row[]> => {
    const ids = [...new Map(of.map((row) => [sameValueText(row[by]), row[by]])).values()];
    const found: Row[] = [];
    for (let start = 0; start < ids.length; start += IDS_PER_STATEMENT) {
      const chunk = ids.slice(start, start + IDS_PER_STATEMENT);
      found.push(...(await table.findMany({ where: { [by]: { in: chunk } } })));
    }
    return found;
  };
  const isKeyed = (row: Row): boolean => isThere(row[primaryKey]);
  const byKey = new Map(
    (await storedBy(primaryKey, unmarked.filter(isKeyed))).map((stored) => [
      sameValueText(stored[primaryKey]),
      stored,
    ]),
  );
  const shows = (row: Row, field: string): string =>
    sameValueText([field, row[person], row[field]]);
  const byValue = new Map<string, Row>();
  const nameless = unmarked.filter((row) => !isKeyed(row));
  for (const stored of await storedBy(person, nameless)) {
    for (const { field, fromField } of layout.personal) {
      const shown = shows(stored, field);
      // Of several alike, one copied: which of them it was is not told.
      if (!byValue.has(shown) || isThere(stored[fromField])) byValue.set(shown, stored);
    }
  }
  return rows.map((row) => {
    const marks = unmarkedIn(row).flatMap(({ field, keyField, fromField }) => {
      const stored = isKeyed(row)
        ? byKey.get(sameValueText(row[primaryKey]))
        : byValue.get(shows(row, field));
      return stored === undefined
        ? []
        : [
            [keyField, stored[keyField] ?? null],
            [fromField, stored[fromField] ?? null],
          ];
    });
    return marks.length === 0 ? row : { ...row, ...Object.fromEntries(marks) };
  });
};
