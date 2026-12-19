import { describe, expect, it } from "vitest";
import { fieldBuilder as f } from "../../modules/view.ts";
import { storedFields } from "../storage/sealed-fields.ts";
import { postgresqlDialect } from "./dialect.ts";
import {
  createSqlRestrictedReads,
  restrictedRowsCondition,
  retainedRowsCondition,
} from "./restricted-persons.ts";

const COPY = '"bounda_restricted_persons"';

describe("the conditions on who is restricted, on PostgreSQL", () => {
  it("bind their values from the offset they are given", () => {
    expect(
      restrictedRowsCondition({
        restrictedPersons: COPY,
        person: '"t"."customer_id"',
        categories: ["profile"],
        dialect: postgresqlDialect,
      })(2),
    ).toEqual({
      sql: `NOT EXISTS (SELECT 1 FROM ${COPY} WHERE ${COPY}."person" = "t"."customer_id" AND ${COPY}."category" IN ($3, $4))`,
      params: ["", "profile"],
    });
  });

  it("read a row with nothing kept, or with something in force and nothing kept in the clear, binding nothing", () => {
    const none = (key: string) => `(${key} IS NULL OR ${key} NOT LIKE 'retained:%')`;
    const inForce = (key: string) => `(${key} <> 'forgotten' AND ${key} NOT LIKE 'retained:%')`;
    const condition = (clear: readonly string[]) =>
      retainedRowsCondition({ keys: ["a", "b"], clear, dialect: postgresqlDialect });
    expect(condition([])).toBe(
      `((${none("a")} AND ${none("b")}) OR (${inForce("a")} OR ${inForce("b")}))`,
    );
    expect(condition(["b"])).toBe(
      `((${none("a")} AND ${none("b")}) OR (${none("b")} AND (${inForce("a")} OR ${inForce("b")})))`,
    );
  });

  it("render for hand-written SQL with every value a literal, a category with a backslash as an escape string", () => {
    const reads = createSqlRestrictedReads({
      readModel: "notes",
      table: "bounda_rm_notes",
      fields: storedFields({
        readModel: "notes",
        fields: {
          noteId: f.string().primaryKey(),
          customerId: f.string().index().person(),
          text: f.string().optional().personal({ category: "it's \\ odd" }),
        },
      }),
      dialect: postgresqlDialect,
      executor: { run: async () => undefined, all: async () => [] },
      restrictedPersons: COPY,
    });
    const requested = (person: string) =>
      `NOT EXISTS (SELECT 1 FROM ${COPY} WHERE ${COPY}."person" = ${person} AND ${COPY}."category" IN ('', E'it''s \\\\ odd'))`;
    expect(reads.condition("unrestricted")).toBe(
      `(${requested('"bounda_rm_notes"."customer_id"')} AND ("bounda_rm_notes"."text__key" IS NULL OR "bounda_rm_notes"."text__key" NOT LIKE 'retained:%'))`,
    );
    const read = `(("bounda_rm_notes"."text__key" IS NULL OR "bounda_rm_notes"."text__key" NOT LIKE 'retained:%')) OR (("bounda_rm_notes"."text__key" <> 'forgotten' AND "bounda_rm_notes"."text__key" NOT LIKE 'retained:%'))`;
    expect(reads.condition("unrestricted", undefined, [])).toBe(
      `(${requested('"bounda_rm_notes"."customer_id"')} AND (${read}))`,
    );
    expect(reads.condition("unrestricted", undefined, ["text"])).toBe(
      `(${requested('"bounda_rm_notes"."customer_id"')} AND (${read}) AND ("bounda_rm_notes"."text__key" IS NULL OR "bounda_rm_notes"."text__key" NOT LIKE 'retained:%'))`,
    );
    expect(reads.condition("retained", "n", ["text"])).toBe(reads.condition("retained", "n"));
    expect(reads.condition("retained", "n")).toBe(`(${requested('n."customer_id"')})`);
    expect(reads.condition("all", "n")).toBe(
      '(n."customer_id" IS NULL OR n."customer_id" IS NOT NULL)',
    );
  });
});
