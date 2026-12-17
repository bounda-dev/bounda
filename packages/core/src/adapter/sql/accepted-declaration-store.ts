import type {
  AcceptedDeclaration,
  AcceptedDeclarationStore,
} from "../storage/accepted-declaration-store.ts";
import type { SqlDialect } from "./dialect.ts";
import type { SqlExecutor } from "./sql-table.ts";

// The one row's key.
const SCOPE = "app";

export interface AcceptedDeclarationTableStatementFunction {
  (table: string): string;
}

// The same on both engines.
export const acceptedDeclarationTableStatement: AcceptedDeclarationTableStatementFunction = (
  table,
) =>
  `CREATE TABLE IF NOT EXISTS ${table} (
    "scope" TEXT NOT NULL PRIMARY KEY,
    "declaration" TEXT NOT NULL
  )`;

export interface CreateSqlAcceptedDeclarationStoreArgs {
  readonly db: SqlExecutor;
  /**
   * Already quoted.
   */
  readonly table: string;
  readonly dialect: Pick<SqlDialect, "placeholder">;
}

export interface CreateSqlAcceptedDeclarationStoreFunction {
  (args: CreateSqlAcceptedDeclarationStoreArgs): AcceptedDeclarationStore;
}

/**
 * `AcceptedDeclarationStore` on the SQL SQLite and PostgreSQL both speak.
 */
export const createSqlAcceptedDeclarationStore: CreateSqlAcceptedDeclarationStoreFunction = ({
  db,
  table,
  dialect,
}) => {
  const p = dialect.placeholder;
  return {
    get: async () => {
      const [row] = await db.all(`SELECT "declaration" FROM ${table} WHERE "scope" = ${p(1)}`, [
        SCOPE,
      ]);
      return row === undefined
        ? null
        : (JSON.parse(String(row.declaration)) as AcceptedDeclaration);
    },
    put: async (declaration) => {
      await db.run(
        `INSERT INTO ${table} ("scope", "declaration") VALUES (${p(1)}, ${p(2)}) ON CONFLICT ("scope") DO UPDATE SET "declaration" = excluded."declaration"`,
        [SCOPE, JSON.stringify(declaration)],
      );
    },
  };
};
