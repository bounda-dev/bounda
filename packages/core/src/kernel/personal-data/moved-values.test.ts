import { describe, expect, it } from "vitest";
import { movedAmong, sealedInOf } from "./moved-values.ts";

describe("movedAmong", () => {
  it("tells the values of fields that count in more than one category, once each", () => {
    const categories: Readonly<Record<string, readonly string[]>> = {
      card: ["contact", "cards", "contact"],
      name: ["contact", "contact"],
      gone: ["contact", "cards"],
    };
    expect(
      movedAmong({ card: "4111", name: "Ada", gone: null }, (field) => categories[field] ?? []),
    ).toEqual([{ value: "4111", sealedIn: ["contact", "cards"] }]);
    expect(movedAmong(null, () => ["contact", "cards"])).toEqual([]);
  });
});

describe("sealedInOf", () => {
  it("gives the categories of every moved value another is, or has in it", () => {
    const moved = [
      { value: "4111-1111", sealedIn: ["cards", "contact"] },
      { value: "hunter22", sealedIn: ["logins", "contact"] },
    ];
    expect(sealedInOf(moved, "ada", { paid: "with 4111-1111" })).toEqual(["cards", "contact"]);
    expect(sealedInOf(moved, "ada", "4111-1111 hunter22")).toHaveLength(4);
    expect(sealedInOf(moved, "ada", "Ada")).toEqual([]);
    for (const value of [true, "A+", '{"pan":"4111"}']) {
      expect(sealedInOf([{ value, sealedIn: ["cards", "contact"] }], "ada", value)).toHaveLength(2);
    }
    expect(sealedInOf([], "ada", "4111-1111")).toEqual([]);
  });
});
