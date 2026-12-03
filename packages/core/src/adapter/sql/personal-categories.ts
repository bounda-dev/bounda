import type { SqlDialect } from "./dialect.ts";

export interface PersonalCategoriesTableStatementArgs {
  readonly dialect: Pick<SqlDialect, "name">;
  /**
   * Already quoted.
   */
  readonly table: string;
}

export interface PersonalCategoriesTableStatementFunction {
  (args: PersonalCategoriesTableStatementArgs): string;
}

/**
 * The statement that creates the catalogue of personal categories
 * `PersonalKeyStore.recordedCategories` reads: one row per category a key was ever added in.
 */
export const personalCategoriesTableStatement: PersonalCategoriesTableStatementFunction = ({
  dialect,
  table,
}) =>
  `CREATE TABLE IF NOT EXISTS ${table} (
    "category" TEXT NOT NULL PRIMARY KEY
  )${dialect.name === "sqlite" ? " WITHOUT ROWID" : ""}`;

export interface FillPersonalCategoriesStatementArgs {
  /**
   * Both already quoted.
   */
  readonly table: string;
  readonly keys: string;
}

export interface FillPersonalCategoriesStatementFunction {
  (args: FillPersonalCategoriesStatementArgs): string;
}

/**
 * The statement that records in the catalogue the category of every key the store holds, for the
 * migration that creates the catalogue over keys added before it.
 */
export const fillPersonalCategoriesStatement: FillPersonalCategoriesStatementFunction = ({
  table,
  keys,
}) =>
  `INSERT INTO ${table} ("category") SELECT DISTINCT "category" FROM ${keys} WHERE TRUE ON CONFLICT DO NOTHING`;
