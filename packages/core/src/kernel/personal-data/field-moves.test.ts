import { describe, expect, it } from "vitest";
import type { AcceptedField } from "../../adapter/storage/accepted-declaration-store.ts";
import { renamedThrough } from "./field-moves.ts";

const day = (at: number): string => new Date(Date.UTC(2026, 2, 1 + at)).toISOString();

// A field in each category since the day beside it.
type Place = readonly [category: string, since: number, renamed?: "renamed"];

const field = (...places: readonly Place[]): AcceptedField => {
  const all: readonly AcceptedField[] = places.map(([category, at, renamed]) => ({
    categories: [category],
    acceptedAt: day(at),
    ...(renamed === undefined ? {} : { renamed: day(at) }),
  }));
  const last = all.at(-1) as AcceptedField;
  return all.length === 1 ? last : { ...last, before: all.slice(0, -1) };
};

const placesOf = (names: readonly (AcceptedField | undefined)[], written = day(0)) => {
  const through = renamedThrough(names, written);
  return (
    through &&
    [...(through.before ?? []), through].map(
      ({ categories, acceptedAt }) =>
        `${categories.join()}@${(Date.parse(acceptedAt) - Date.parse(day(0))) / 86_400_000}`,
    )
  );
};

describe("where a value stored under another name was", () => {
  it("is where that name was until the field took it over, whatever else the field was renamed from", () => {
    expect(
      placesOf([
        field(["news", 0], ["contact", 1]),
        field(["books", 0], ["invoices", 2, "renamed"]),
      ]),
    ).toEqual(["news@0", "contact@1", "invoices@2"]);
  });

  it("goes through every name it had, each from when the last one to take it did", () => {
    expect(
      placesOf([
        field(["contact", 0]),
        field(["news", 0], ["receipts", 1, "renamed"]),
        field(["news", 0], ["receipts", 1, "renamed"], ["invoices", 2, "renamed"], ["books", 3]),
      ]),
    ).toEqual(["contact@0", "receipts@1", "invoices@2", "books@3"]);
  });

  it("ends where a name went on for what else it gives", () => {
    expect(
      placesOf([
        field(["contact", 0], ["invoices", 1], ["books", 2]),
        field(["contact", 0], ["offers", 1, "renamed"], ["books", 3]),
      ]),
    ).toEqual(["contact@0", "offers@1", "books@3"]);
  });

  it("is told by nothing for a name nothing is known of, nor one the code marked all along", () => {
    const taken = field(["contact", 0], ["invoices", 2, "renamed"]);
    expect(placesOf([field(["contact", 0]), undefined, taken])).toBe(null);
    expect(placesOf([undefined, taken])).toBe(null);
    expect(placesOf([field(["contact", 0]), field(["books", 0], ["invoices", 2])])).toBe(null);
  });

  it("is told by nothing for a name taken before the one it was taken from was there", () => {
    const taken = field(["news", 0], ["invoices", 2, "renamed"]);
    expect(placesOf([field(["contact", 1]), taken])).toEqual(["contact@1", "invoices@2"]);
    expect(placesOf([field(["contact", 2]), taken])).toBe(null);
    expect(placesOf([field(["contact", 0], ["offers", 2, "renamed"]), taken])).toBe(null);
  });

  it("is told by nothing once the code had its name again by when it was written", () => {
    const back = field(["news", 0], ["invoices", 3]);
    const taken = field(["news", 0], ["contact", 1, "renamed"]);
    expect(placesOf([back, taken], day(2))).toEqual(["news@0", "contact@1"]);
    expect(placesOf([back, taken], day(3))).toBe(null);
  });
});
