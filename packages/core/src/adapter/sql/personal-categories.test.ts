import { describe, expect, it } from "vitest";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import {
  fillPersonalCategoriesStatement,
  personalCategoriesTableStatement,
} from "./personal-categories.ts";

describe("personalCategoriesTableStatement", () => {
  it("keys the catalogue by category, without a rowid on SQLite", () => {
    expect(personalCategoriesTableStatement({ dialect: sqliteDialect, table: '"c"' })).toBe(
      `CREATE TABLE IF NOT EXISTS "c" (
    "category" TEXT NOT NULL PRIMARY KEY
  ) WITHOUT ROWID`,
    );
    expect(personalCategoriesTableStatement({ dialect: postgresqlDialect, table: '"c"' })).toBe(
      `CREATE TABLE IF NOT EXISTS "c" (
    "category" TEXT NOT NULL PRIMARY KEY
  )`,
    );
  });
});

describe("fillPersonalCategoriesStatement", () => {
  it("records once the category of every key the store holds", () => {
    expect(fillPersonalCategoriesStatement({ table: '"c"', keys: '"k"' })).toBe(
      'INSERT INTO "c" ("category") SELECT DISTINCT "category" FROM "k" WHERE TRUE ON CONFLICT DO NOTHING',
    );
  });
});
