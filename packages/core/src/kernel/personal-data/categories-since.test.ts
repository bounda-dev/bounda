import { describe, expect, it } from "vitest";
import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { categoriesSince } from "./categories-since.ts";

const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();

const declaration: AcceptedDeclaration = {
  categories: {},
  fields: {
    "event:customer.CardAdded:card": {
      categories: ["contact"],
      acceptedAt: at(20),
      walked: 7,
      before: [
        { categories: ["news"], acceptedAt: at(1) },
        { categories: ["news", "cards"], acceptedAt: at(10), walked: 4 },
      ],
    },
    "command:customer.AddCard:card": {
      categories: ["contact"],
      acceptedAt: at(20),
      walked: 7,
      before: [{ categories: ["cards"], acceptedAt: at(1) }],
    },
    "command:customer.Pay:card": { categories: ["invoices"], acceptedAt: at(1) },
  },
};

const marked = new Map<string, unknown>();

const since = (
  written: string,
  position: number,
  owner: string | null = "event:customer.CardAdded",
) => categoriesSince({ declaration, marked, owner, written, position })("card");

describe("categoriesSince", () => {
  it("is where a field was when its value was written and everywhere it went from there", () => {
    expect(since(at(2), 1)).toEqual(["news", "cards", "contact"]);
    expect(since(at(12), 5)).toEqual(["news", "cards", "contact"]);
    expect(since(at(21), 8)).toEqual(["contact"]);
  });

  it("counts from before a move a value written as it was accepted, or that its walk went past", () => {
    expect(since(at(20), 8)).toContain("cards");
    expect(since(at(21), 7)).toContain("cards");
  });

  it("is every place of one written before the first known", () => {
    expect(since(at(0), 1)).toEqual(["news", "cards", "contact"]);
  });

  it("looks for a removed command's field among every command's", () => {
    const pending = Number.POSITIVE_INFINITY;
    expect(since(at(2), pending, null)).toEqual(["cards", "contact", "invoices"]);
    expect(since(at(21), pending, null)).toEqual(["contact", "invoices"]);
    expect(since(at(21), pending, "command:customer.AddCard")).toEqual(["contact"]);
  });

  it("counts from before a move a value a walk halfway through a batch brought on", () => {
    const ahead = {
      categories: {},
      fields: {
        "event:a.B:card": {
          categories: ["contact"],
          acceptedAt: at(20),
          walked: 4,
          ahead: [9],
          before: [{ categories: ["cards"], acceptedAt: at(1) }],
        },
      },
    };
    const of = (position: number) =>
      categoriesSince({
        declaration: ahead,
        marked,
        owner: "event:a.B",
        written: at(21),
        position,
      })("card");
    expect([of(8), of(9)]).toEqual([["contact"], ["cards", "contact"]]);
  });

  it("counts a value older than its field's name as every one the code dropped beside it", () => {
    const renamed = {
      categories: {},
      fields: {
        "event:a.B:nickname": { categories: ["contact"], acceptedAt: at(1) },
        "event:a.B:card": {
          categories: ["contact"],
          acceptedAt: at(10),
          before: [{ categories: ["cards"], acceptedAt: at(1) }],
        },
        "event:a.B:health": { categories: ["health"], acceptedAt: at(1) },
        "event:a.C:other": { categories: ["other"], acceptedAt: at(1) },
        "event:a.B:number": { categories: ["contact"], acceptedAt: at(1), renamed: at(20) },
      },
    };
    const of = (written: string) =>
      categoriesSince({
        declaration: renamed,
        marked: new Map([
          ["event:a.B:number", {}],
          ["event:a.B:health", {}],
        ]),
        owner: "event:a.B",
        written,
        position: 3,
      })("number");
    expect([...of(at(5))].sort()).toEqual(["cards", "contact"]);
    expect(of(at(21))).toEqual(["contact"]);
  });

  it("is nothing of a field the database knows nothing of", () => {
    expect(since(at(2), 1, "event:customer.Other")).toEqual([]);
    expect(
      categoriesSince({ declaration: null, marked, owner: null, written: at(2), position: 1 })(
        "card",
      ),
    ).toEqual([]);
  });
});
