import { describe, expect, it } from "vitest";
import { createHeldValues } from "./held-values.ts";

const holding = (...values: readonly unknown[]) => {
  const held = createHeldValues("ada-1");
  held.add(values);
  return held.quotedBy;
};

describe("createHeldValues", () => {
  it("finds a value inside another, whatever its case and however deep", () => {
    const quoted = holding("AB-4111-1111");
    expect(quoted("ab-4111-1111")).toBe(true);
    expect(quoted("Ada paid with AB-4111-1111 twice")).toBe(true);
    expect(quoted({ paid: [{ with: "AB-4111-1111" }] })).toBe(true);
    expect(quoted("4111")).toBe(false);
  });

  it("finds a short one, and part of one, only where it is all the other says", () => {
    const quoted = holding("1234", { number: "4111-1111", country: "Germany", month: 4 });
    expect(["1234", "4111-1111", "Germany"].map(quoted)).toEqual([true, true, true]);
    expect(["1234 Main Street", "Berlin, Germany", "4", 4].map(quoted)).toEqual([
      false,
      false,
      false,
      false,
    ]);
  });

  it("finds a number wherever it is kept as text, and nothing in the person's id or while it holds none", () => {
    expect(holding(41111111)("41111111")).toBe(true);
    expect(holding("ada-1")("ada-1")).toBe(false);
    expect(holding()("anything")).toBe(false);
  });
});
