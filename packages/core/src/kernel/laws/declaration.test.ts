import { describe, expect, it } from "vitest";
import { specialKindsOf } from "./declaration.ts";

describe("specialKindsOf", () => {
  it("is the kinds of article 9 among what a category holds, and null for none", () => {
    expect(specialKindsOf({ holds: ["identifiers", "health"] })).toEqual(["health"]);
    expect(specialKindsOf({ holds: ["identifiers"] })).toBeNull();
    expect(specialKindsOf({ holds: null })).toBeNull();
  });
});
