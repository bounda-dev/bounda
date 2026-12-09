import type { LineageName, LineageRole } from "../storage/event-store.ts";
import type { SqlDialect } from "./dialect.ts";
import { type InsertStatement, MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";
import { codePointOrder } from "./order.ts";

export interface LineageNamesTableStatementArgs {
  readonly dialect: Pick<SqlDialect, "name">;
  /**
   * Already quoted.
   */
  readonly table: string;
}

export interface LineageNamesTableStatementFunction {
  (args: LineageNamesTableStatementArgs): string;
}

/**
 * The statement that creates the table of the names of lineages `EventStore.lineageNames` reads:
 * one row per kind, scope and name, with the identity of its lineage and its role in it.
 */
export const lineageNamesTableStatement: LineageNamesTableStatementFunction = ({
  dialect,
  table,
}) =>
  `CREATE TABLE IF NOT EXISTS ${table} (
    "kind" TEXT NOT NULL,
    "scope" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "identity" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    PRIMARY KEY ("kind", "scope", "name")
  )${dialect.name === "sqlite" ? " WITHOUT ROWID" : ""}`;

export interface RecordLineageStatementsArgs {
  readonly dialect: Pick<SqlDialect, "placeholder">;
  /**
   * Already quoted.
   */
  readonly table: string;
  readonly names: readonly LineageName[];
}

export interface RecordLineageStatementsFunction {
  (args: RecordLineageStatementsArgs): readonly InsertStatement[];
}

const PARAMETERS_PER_NAME = 5;

const NAMES_PER_INSERT = Math.floor(MAX_PARAMETERS_PER_STATEMENT / PARAMETERS_PER_NAME);

// One row per name, the last given counting, in an order every writer shares, so two that write the
// same names lock them alike: PostgreSQL refuses a statement that updates a row twice.
const namesInOrder = (names: readonly LineageName[]): readonly LineageName[] => {
  const kept = new Map<string, LineageName>();
  for (const { kind, scope, name, identity, role } of names) {
    kept.set(JSON.stringify([kind, scope, name]), { kind, scope, name, identity, role });
  }
  return [...kept.values()].sort(
    (a, b) =>
      codePointOrder(a.kind, b.kind) ||
      codePointOrder(a.scope, b.scope) ||
      codePointOrder(a.name, b.name),
  );
};

/**
 * The statements that record each of `names`, adding one not recorded yet and giving one recorded
 * the identity and role given: run in one transaction.
 */
export const recordLineageStatements: RecordLineageStatementsFunction = ({
  dialect,
  table,
  names,
}) => {
  const ordered = namesInOrder(names);
  const statements: InsertStatement[] = [];
  for (let start = 0; start < ordered.length; start += NAMES_PER_INSERT) {
    const slice = ordered.slice(start, start + NAMES_PER_INSERT);
    const rows = slice.map((_, row) => {
      const first = row * PARAMETERS_PER_NAME + 1;
      return `(${Array.from({ length: PARAMETERS_PER_NAME }, (_, index) => dialect.placeholder(first + index)).join(", ")})`;
    });
    statements.push({
      sql: `INSERT INTO ${table} ("kind", "scope", "name", "identity", "role") VALUES ${rows.join(", ")} ON CONFLICT ("kind", "scope", "name") DO UPDATE SET "identity" = excluded."identity", "role" = excluded."role"`,
      params: slice.flatMap(({ kind, scope, name, identity, role }) => [
        kind,
        scope,
        name,
        identity,
        role,
      ]),
    });
  }
  return statements;
};

export interface SelectLineageNamesStatementFunction {
  (table: string): string;
}

/**
 * The statement that reads every name of every lineage, each row one `lineageNameOfRow` decodes.
 */
export const selectLineageNamesStatement: SelectLineageNamesStatementFunction = (table) =>
  `SELECT "kind", "scope", "name", "identity", "role" FROM ${table}`;

export interface LineageNameOfRowFunction {
  (row: Readonly<Record<string, unknown>>): LineageName;
}

/**
 * A name of a lineage as `selectLineageNamesStatement` reads it.
 */
export const lineageNameOfRow: LineageNameOfRowFunction = (row) => ({
  kind: String(row.kind),
  scope: String(row.scope),
  name: String(row.name),
  identity: String(row.identity),
  role: String(row.role) as LineageRole,
});
