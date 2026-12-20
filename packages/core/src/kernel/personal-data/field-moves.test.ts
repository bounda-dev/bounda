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
    ...(renamed === undefined ? {} : { renamed: true as const }),
  }));
  const last = all.at(-1) as AcceptedField;
  return all.length === 1 ? last : { ...last, before: all.slice(0, -1) };
};

const gone = (...places: readonly Place[]) => ({
  field: field(...places),
  marked: false,
});
const kept = (...places: readonly Place[]) => ({ field: field(...places), marked: true });

const placesOf = (names: Parameters<typeof renamedThrough>[0]) => {
  const through = renamedThrough(names);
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
      placesOf([gone(["news", 0], ["contact", 1]), kept(["books", 0], ["invoices", 2, "renamed"])]),
    ).toEqual(["news@0", "contact@1", "invoices@2"]);
  });

  it("is taken over last by the field's own name, which the one before it took as well", () => {
    expect(
      placesOf([
        gone(["offers", 0], ["contact", 2]),
        kept(["news", 0], ["receipts", 1, "renamed"], ["invoices", 3, "renamed"]),
      ]),
    ).toEqual(["offers@0", "contact@2", "invoices@3"]);
  });

  it("ends where a name went on for another value", () => {
    expect(
      placesOf([
        kept(["contact", 0], ["invoices", 1], ["books", 2]),
        kept(["invoices", 0], ["offers", 1, "renamed"], ["books", 3]),
      ]),
    ).toEqual(["contact@0", "offers@1", "books@3"]);
  });

  it("goes on where a field that was another value's is since the name went", () => {
    expect(
      placesOf([gone(["invoices", 0], ["books", 1]), kept(["contact", 0], ["invoices", 2])]),
    ).toEqual(["invoices@0", "books@1", "invoices@2"]);
  });

  it("goes through every name it had", () => {
    expect(
      placesOf([
        gone(["contact", 0]),
        gone(["contact", 0], ["receipts", 1, "renamed"]),
        kept(["contact", 0], ["invoices", 2, "renamed"]),
      ]),
    ).toEqual(["contact@0", "receipts@1", "invoices@2"]);
  });

  it("passes over a name nothing is known of", () => {
    expect(
      placesOf([
        gone(["contact", 0]),
        { field: undefined, marked: false },
        kept(["contact", 0], ["invoices", 2, "renamed"]),
      ]),
    ).toEqual(["contact@0", "invoices@2"]);
    expect(placesOf([{ field: undefined, marked: false }, kept(["contact", 0])])).toBe(null);
  });

  it("goes where the field tells a name nothing is known of was, when it went on from there", () => {
    expect(
      placesOf([
        gone(["contact", 0]),
        { field: undefined, marked: false },
        kept(["contact", 0], ["receipts", 1, "renamed"], ["invoices", 2, "renamed"]),
      ]),
    ).toEqual(["contact@0", "receipts@1", "invoices@2"]);
  });

  it("changes hands when two names that stay moved at once", () => {
    expect(
      placesOf([kept(["contact", 0], ["invoices", 1]), kept(["books", 0], ["offers", 1])]),
    ).toEqual(["contact@0", "offers@1"]);
  });

  it("is told by nothing when they never did, nor when the field never went where it is since", () => {
    expect(
      placesOf([kept(["contact", 0], ["invoices", 1]), kept(["books", 0], ["offers", 2])]),
    ).toBe(null);
    expect(placesOf([gone(["contact", 0]), kept(["books", 0])])).toBe(null);
  });

  it("stays where the name was when the field is there as well", () => {
    expect(placesOf([gone(["news", 0], ["contact", 1]), kept(["contact", 0])])).toEqual([
      "news@0",
      "contact@1",
    ]);
  });
});
