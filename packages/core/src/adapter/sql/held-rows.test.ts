import { describe, expect, it } from "vitest";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import { postgresqlDialect } from "./dialect.ts";
import { plainValue } from "./held-rows.ts";
import { type ColumnDefinition, columnsOf } from "./read-model-schema.ts";

const columnOf = (field: FieldsRecord[string]): ColumnDefinition =>
  columnsOf({
    readModel: "rows",
    fields: { id: f.string().primaryKey(), field },
    dialect: postgresqlDialect,
  })[1] as ColumnDefinition;

const YEAR_ONE = new Date("0001-01-01T00:00:00.000Z");
const YEAR_9999 = new Date("9999-12-31T23:59:59.999Z");

describe("plainValue", () => {
  it.each([
    ["text", f.string(), "ab", { value: "ab", size: 2 }],
    ["a number", f.number(), 1.5, { value: 1.5, size: 0 }],
    ["zero with a sign", f.number(), -0, { value: 0, size: 0 }],
    ["true", f.boolean(), true, { value: true, size: 0 }],
    ["false", f.boolean(), false, { value: false, size: 0 }],
    ["the first date", f.date(), YEAR_ONE, { value: YEAR_ONE, size: 0 }],
    ["the last date", f.date(), YEAR_9999, { value: YEAR_9999, size: 0 }],
    ["JSON", f.json(), { a: [1] }, { value: { a: [1] }, size: 9 }],
    ["no value", f.string().optional(), undefined, { value: null, size: 0 }],
    ["null", f.string().optional(), null, { value: null, size: 0 }],
    ["indexed text", f.string().index(), "x".repeat(500), { value: "x".repeat(500), size: 500 }],
  ])("copies %s", (_, field, value, copy) => {
    expect(plainValue(columnOf(field), value)).toEqual(copy);
  });

  it.each([
    ["no value where one is required", f.string(), undefined],
    ["null where a value is required", f.string(), null],
    ["a number for text", f.string(), 1],
    ["a list for text", f.string(), ["x"]],
    ["text with a NUL", f.string(), "a\u0000"],
    ["half a surrogate pair", f.string(), "\ud800"],
    ["indexed text too long", f.string().index(), "x".repeat(501)],
    ["text for a number", f.number(), "1"],
    ["what is not a number", f.number(), Number.NaN],
    ["a number for a boolean", f.boolean(), 1],
    ["text for a date", f.date(), "2027-01-01"],
    ["an invalid date", f.date(), new Date(Number.NaN)],
    ["a date before the first year", f.date(), new Date("0000-12-31T23:59:59.999Z")],
    ["a date after the last year", f.date(), new Date("+010000-01-01T00:00:00.000Z")],
    ["what JSON cannot say", f.json(), () => undefined],
    ["what JSON says as null", f.json(), Number.NaN],
    ["JSON with a NUL", f.json(), { a: "\u0000" }],
  ])("leaves %s to the engine", (_, field, value) => {
    expect(plainValue(columnOf(field), value)).toBeNull();
  });

  it("copies dates and JSON, so a later change of theirs is not seen", () => {
    const at = new Date(0);
    const tags = ["x"];
    const held = [plainValue(columnOf(f.date()), at), plainValue(columnOf(f.json()), tags)];
    at.setTime(1);
    tags.push("y");
    expect(held.map((copy) => copy?.value)).toEqual([new Date(0), ["x"]]);
  });
});
