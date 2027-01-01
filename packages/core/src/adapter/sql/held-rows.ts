import type { SqlDialect } from "./dialect.ts";
import { MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";
import { quoteIdentifier } from "./identifiers.ts";
import type { SqlFragment } from "./query-builder.ts";
import type { ColumnDefinition } from "./read-model-schema.ts";
import { upsertClause } from "./sql-table.ts";

// What the batch knows of the row under a primary key, its values encoded, in the columns' order.
export type HeldRow =
  // Takes the place of whatever the table has there.
  | { readonly kind: "row"; readonly values: readonly unknown[] }
  // The table's own row, as read, with the columns changed since: the rest are never written back,
  // since what the app's SQL stored in them may hold more than a read gives.
  | {
      readonly kind: "known";
      readonly values: readonly unknown[];
      readonly changed: ReadonlySet<ColumnDefinition>;
    }
  // Goes in only if the table has no row there.
  | { readonly kind: "insert"; readonly values: readonly unknown[] }
  | { readonly kind: "patch"; readonly values: ReadonlyMap<ColumnDefinition, unknown> }
  // No row, `written` when the table may still have one.
  | { readonly kind: "gone"; readonly written: boolean };

// PostgreSQL counts them in 16 bits.
const MAX_POSTGRESQL_PARAMETERS = 60_000;

// PostgreSQL finds a few rows by their key through its index, but reads the whole table, which a
// rebuild fills ever larger, for a join on many.
const MAX_ROWS_BY_KEY = 100;

// PostgreSQL refuses a B-tree entry over a third of a page, which no text this long reaches.
const MAX_INDEXED_LENGTH = 500;

export interface PlainValue {
  readonly value: unknown;
  // Its characters, for text and JSON.
  readonly size: number;
}

const NUL = "\u0000";

// Text either engine refuses, or stores as other text.
const isStorable = (text: string): boolean => !text.includes(NUL) && text.isWellFormed();

// `jsonb` holds neither, and `JSON.stringify` writes both as escapes.
const UNSTORABLE_ESCAPE = /\\u(?:0000|d[89a-f])/;

const storableJson = (value: unknown): PlainValue | null => {
  const text: string | undefined = JSON.stringify(value);
  // JSON's own `null`, as `NaN` is written, is a value in the column, not the lack of one.
  return text === undefined || text === "null" || UNSTORABLE_ESCAPE.test(text)
    ? null
    : { value: JSON.parse(text), size: text.length };
};

const MAX_YEAR = 9_999;

export interface PlainValueFunction {
  (column: ColumnDefinition, value: unknown): PlainValue | null;
}

// A copy of the value, when the engine is sure to take it and to give it back equal; `null` for any
// other, which is written at once instead: what it fails with is then the failure of the projection
// that wrote it, and what it reads as is what the engine says.
export const plainValue: PlainValueFunction = (column, value) => {
  if (value === undefined || value === null)
    return column.nullable ? { value: null, size: 0 } : null;
  const inTree =
    (column.primaryKey || column.indexed || column.unique) && column.indexMethod === undefined;
  const indexable = (size: number): boolean => !inTree || size <= MAX_INDEXED_LENGTH;
  switch (column.type) {
    case "string":
      return typeof value === "string" && indexable(value.length) && isStorable(value)
        ? { value, size: value.length }
        : null;
    case "number":
      // Zero has no sign once stored.
      return typeof value === "number" && Number.isFinite(value)
        ? { value: value + 0, size: 0 }
        : null;
    case "boolean":
      return typeof value === "boolean" ? { value, size: 0 } : null;
    case "date": {
      if (!(value instanceof Date)) return null;
      const year = value.getUTCFullYear();
      return year >= 1 && year <= MAX_YEAR ? { value: new Date(value), size: 0 } : null;
    }
    case "json": {
      const copy = storableJson(value);
      return copy !== null && indexable(copy.size) ? copy : null;
    }
  }
};

export interface HeldRowsStatementsArgs {
  readonly table: string;
  readonly columns: readonly ColumnDefinition[];
  readonly dialect: SqlDialect;
  // By the encoded primary key.
  readonly rows: ReadonlyMap<unknown, HeldRow>;
}

export interface HeldRowsStatementsFunction {
  (args: HeldRowsStatementsArgs): readonly SqlFragment[];
}

// Few statements that leave the table with the rows as held. No two touch one row, so their order
// does not matter.
export const heldRowsStatements: HeldRowsStatementsFunction = ({
  table,
  columns,
  dialect,
  rows: held,
}) => {
  const primaryKey = columns.find((column) => column.primaryKey) as ColumnDefinition;
  const target = quoteIdentifier(table);
  const maxParameters =
    dialect.name === "postgresql" ? MAX_POSTGRESQL_PARAMETERS : MAX_PARAMETERS_PER_STATEMENT;

  const valuesClause = (
    rows: readonly (readonly unknown[])[],
    types: readonly ColumnDefinition[],
  ) => {
    const params: unknown[] = [];
    const clause = rows.map((row) => {
      const values = row.map((value, index) => {
        params.push(value);
        const placeholder = dialect.placeholder(params.length);
        return dialect.name === "postgresql"
          ? `${placeholder}::${(types[index] as ColumnDefinition).sqlType}`
          : placeholder;
      });
      return `(${values.join(", ")})`;
    });
    return { sql: `VALUES ${clause.join(", ")}`, params };
  };

  const inStatements = (
    rows: readonly (readonly unknown[])[],
    types: readonly ColumnDefinition[],
    statement: (values: string) => string,
    maxRows = Number.POSITIVE_INFINITY,
  ): SqlFragment[] => {
    const size = Math.max(1, Math.min(maxRows, Math.floor(maxParameters / types.length)));
    const statements: SqlFragment[] = [];
    for (let start = 0; start < rows.length; start += size) {
      const { sql, params } = valuesClause(rows.slice(start, start + size), types);
      statements.push({ sql: statement(sql), params });
    }
    return statements;
  };

  const insertOf =
    (onConflict: string) =>
    (values: string): string =>
      `INSERT INTO ${target} (${columns.map((column) => quoteIdentifier(column.name)).join(", ")}) ${values} ON CONFLICT (${quoteIdentifier(primaryKey.name)}) ${onConflict}`;

  const updateOf =
    (changed: readonly ColumnDefinition[]) =>
    (values: string): string => {
      const given = ["key", ...changed.map((_, index) => `value_${index}`)];
      const assignments = changed.map(
        (column, index) => `${quoteIdentifier(column.name)} = "given"."value_${index}"`,
      );
      return `WITH "given" (${given.map((column) => `"${column}"`).join(", ")}) AS (${values}) UPDATE ${target} SET ${assignments.join(", ")} FROM "given" WHERE ${target}.${quoteIdentifier(primaryKey.name)} = "given"."key"`;
    };

  const rows: (readonly unknown[])[] = [];
  const inserts: (readonly unknown[])[] = [];
  const gone: (readonly unknown[])[] = [];
  const patches = new Map<
    string,
    { readonly changed: readonly ColumnDefinition[]; readonly rows: unknown[][] }
  >();
  const patch = (
    key: unknown,
    changed: readonly ColumnDefinition[],
    valueFor: (column: ColumnDefinition) => unknown,
  ): void => {
    if (changed.length === 0) return;
    const id = changed.map((column) => column.name).join();
    const same = patches.get(id) ?? { changed, rows: [] };
    same.rows.push([key, ...changed.map(valueFor)]);
    patches.set(id, same);
  };
  for (const [key, entry] of held) {
    switch (entry.kind) {
      case "row":
        rows.push(entry.values);
        break;
      case "insert":
        inserts.push(entry.values);
        break;
      case "known":
        patch(
          key,
          columns.filter((column) => entry.changed.has(column)),
          (column) => entry.values[columns.indexOf(column)],
        );
        break;
      case "patch":
        patch(
          key,
          columns.filter((column) => entry.values.has(column)),
          (column) => entry.values.get(column),
        );
        break;
      case "gone":
        if (entry.written) gone.push([key]);
    }
  }
  return [
    ...inStatements(rows, columns, insertOf(upsertClause(columns))),
    ...inStatements(inserts, columns, insertOf("DO NOTHING")),
    ...[...patches.values()].flatMap(({ changed, rows: patched }) =>
      inStatements(patched, [primaryKey, ...changed], updateOf(changed), MAX_ROWS_BY_KEY),
    ),
    ...inStatements(
      gone,
      [primaryKey],
      (values) => `DELETE FROM ${target} WHERE ${quoteIdentifier(primaryKey.name)} IN (${values})`,
      MAX_ROWS_BY_KEY,
    ),
  ];
};
