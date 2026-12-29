import { describe, expect, it } from "vitest";
import { keyOriginsOf } from "./key-origins.ts";

const ORIGIN = {
  category: "contact",
  field: "event:customer.Ordered:address",
  from: ["k-1", null],
};

describe("keyOriginsOf", () => {
  it("reads the origins it knows, with nothing else they carry", () => {
    expect(keyOriginsOf([{ ...ORIGIN, more: true }])).toStrictEqual([ORIGIN]);
    expect(keyOriginsOf([])).toEqual([]);
  });

  it.each([
    null,
    undefined,
    ORIGIN,
    [ORIGIN, null],
    ["contact"],
    [{ ...ORIGIN, category: "" }],
    [{ ...ORIGIN, category: null }],
    [{ ...ORIGIN, field: "" }],
    [{ ...ORIGIN, field: 1 }],
    [{ ...ORIGIN, from: "k-1" }],
    [{ ...ORIGIN, from: [] }],
    [{ ...ORIGIN, from: ["k-1", ""] }],
    [{ ...ORIGIN, from: [1] }],
  ])("tells %j from them", (value) => {
    expect(keyOriginsOf(value)).toBeNull();
  });
});
