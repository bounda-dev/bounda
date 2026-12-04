import { describe, expect, it } from "vitest";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import {
  fillNamedCategoriesStatements,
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

describe("fillNamedCategoriesStatements", () => {
  it("reads PostgreSQL's names out of jsonb: the arrays at a payload's keys and at an object's in one, and the recipients' categories cast from text, the strings of each alone", () => {
    const sql = fillNamedCategoriesStatements({
      dialect: postgresqlDialect,
      table: '"c"',
      events: '"e"',
      restrictions: '"r"',
      disclosures: '"d"',
      recipients: '"p"',
      forgottenRecipients: '"f"',
    }).join("\n");
    expect(sql).toContain(
      `jsonb_array_elements(CASE WHEN jsonb_typeof(e."payload"->'restrictions') = 'array' THEN e."payload"->'restrictions' ELSE '[]'::jsonb END) AS o("value"), jsonb_array_elements(CASE WHEN jsonb_typeof(o."value"->'categories') = 'array' THEN o."value"->'categories' ELSE '[]'::jsonb END) AS n("value") WHERE`,
    );
    expect(sql).toContain(
      `AND TRUE AND jsonb_typeof(o."value") = 'object' AND TRUE AND jsonb_typeof(n."value") = 'string' ON CONFLICT DO NOTHING`,
    );
    expect(sql).toContain(
      `INSERT INTO "c" ("category") SELECT DISTINCT n."value" #>> '{}' FROM "p" AS r, jsonb_array_elements(CASE WHEN jsonb_typeof(r."categories"::jsonb) = 'array' THEN r."categories"::jsonb ELSE '[]'::jsonb END) AS n("value") WHERE TRUE AND jsonb_typeof(n."value") = 'string' ON CONFLICT DO NOTHING`,
    );
  });
});
