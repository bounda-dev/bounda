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
  it("reads PostgreSQL's names out of jsonb: the arrays at a payload's keys and at an object's in one, the text at an object's key, and the recipients' categories cast from text, the strings of each alone", () => {
    const sql = fillNamedCategoriesStatements({
      dialect: postgresqlDialect,
      table: '"c"',
      events: '"e"',
      restrictions: '"r"',
      disclosures: '"d"',
      recipients: '"p"',
      forgottenRecipients: '"f"',
      forgetLedger: { table: '"l"', columns: new Set() },
    }).join("\n");
    expect(sql).toContain(
      `jsonb_array_elements(CASE WHEN jsonb_typeof(e."payload"->'restrictions') = 'array' THEN e."payload"->'restrictions' ELSE '[]'::jsonb END) AS o("value"), jsonb_array_elements(CASE WHEN jsonb_typeof(o."value"->'categories') = 'array' THEN o."value"->'categories' ELSE '[]'::jsonb END) AS n("value") WHERE`,
    );
    expect(sql).toContain(
      `AND TRUE AND jsonb_typeof(o."value") = 'object' AND TRUE AND jsonb_typeof(n."value") = 'string' ON CONFLICT DO NOTHING`,
    );
    expect(sql).toContain(
      `INSERT INTO "c" ("category") SELECT DISTINCT o."value"->>'category' FROM "e" AS e, jsonb_array_elements(CASE WHEN jsonb_typeof(e."payload"->'lifts') = 'array' THEN e."payload"->'lifts' ELSE '[]'::jsonb END) AS o("value") WHERE`,
    );
    expect(sql).toContain(
      `AND TRUE AND jsonb_typeof(o."value") = 'object' AND jsonb_typeof(o."value"->'category') = 'string' ON CONFLICT DO NOTHING`,
    );
    expect(sql).toContain(
      `INSERT INTO "c" ("category") SELECT DISTINCT n."value" #>> '{}' FROM "p" AS r, jsonb_array_elements(CASE WHEN jsonb_typeof(r."categories"::jsonb) = 'array' THEN r."categories"::jsonb ELSE '[]'::jsonb END) AS n("value") WHERE TRUE AND jsonb_typeof(n."value") = 'string' ON CONFLICT DO NOTHING`,
    );
    expect(sql).not.toContain('"l"');
  });

  it("reads what a forget ledger's entries name on PostgreSQL out of its columns' text as jsonb, only from the columns it has", () => {
    const fill = (columns: readonly string[]) =>
      fillNamedCategoriesStatements({
        dialect: postgresqlDialect,
        table: '"c"',
        events: '"e"',
        restrictions: '"r"',
        disclosures: '"d"',
        recipients: '"p"',
        forgottenRecipients: '"f"',
        forgetLedger: { table: '"l"', columns: new Set(columns) },
      }).filter((statement) => statement.includes('"l"'));
    const all = fill(["categories", "restriction", "disclosure"]).join("\n");
    expect(all).toContain(
      `INSERT INTO "c" ("category") SELECT DISTINCT n."value" #>> '{}' FROM "l" AS l, jsonb_array_elements(CASE WHEN jsonb_typeof(l."categories"::jsonb) = 'array' THEN l."categories"::jsonb ELSE '[]'::jsonb END) AS n("value") WHERE TRUE AND jsonb_typeof(n."value") = 'string' ON CONFLICT DO NOTHING`,
    );
    expect(all).toContain(
      `FROM "l" AS l, jsonb_array_elements(CASE WHEN jsonb_typeof((l."restriction"::jsonb->'payload')->'restrictions') = 'array' THEN (l."restriction"::jsonb->'payload')->'restrictions' ELSE '[]'::jsonb END) AS o("value"), jsonb_array_elements(CASE WHEN jsonb_typeof(o."value"->'categories') = 'array' THEN o."value"->'categories' ELSE '[]'::jsonb END) AS n("value") WHERE l."restriction" IS NOT NULL AND`,
    );
    expect(all).toContain(
      `INSERT INTO "c" ("category") SELECT DISTINCT l."disclosure"::jsonb->>'category' FROM "l" AS l WHERE jsonb_typeof(l."disclosure"::jsonb->'category') = 'string' ON CONFLICT DO NOTHING`,
    );
    expect(fill([]).length).toBe(0);
    expect(fill(["categories"]).length).toBe(1);
    expect(fill(["restriction"]).length).toBe(7);
    expect(fill(["disclosure"]).length).toBe(1);
  });
});
