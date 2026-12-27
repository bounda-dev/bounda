import { describe, expect, it } from "vitest";
import { holdsForgetting } from "./refusal.ts";

const objection = { ground: "objection-pending", category: null } as const;
const contested = { ground: "accuracy-contested", category: "contact" } as const;

describe("holdsForgetting", () => {
  it("lets go of a person nothing restricts", () => {
    for (const categories of [null, ["contact"]]) {
      expect(holdsForgetting({ restrictions: [], categories, reason: "retention" })).toBe(false);
    }
  });

  it("holds the person as a whole on any restriction, and a category on one that covers it", () => {
    const holds = (categories: readonly string[] | null) =>
      holdsForgetting({ restrictions: [contested], categories, reason: "retention" });
    expect(holds(null)).toBe(true);
    expect(holds(["orders", "contact"])).toBe(true);
    expect(holds(["orders"])).toBe(false);
  });

  it("does not hold, on a pending objection, the forgetting that upholds it, and holds any other", () => {
    for (const categories of [null, ["contact"]]) {
      const pending = { restrictions: [objection], categories };
      expect(holdsForgetting({ ...pending, reason: "objection" })).toBe(false);
      expect(holdsForgetting({ ...pending, reason: "retention" })).toBe(true);
      // Another ground still holds what the objection would have forgotten.
      const both = { restrictions: [objection, contested], categories };
      expect(holdsForgetting({ ...both, reason: "objection" })).toBe(true);
    }
  });
});
