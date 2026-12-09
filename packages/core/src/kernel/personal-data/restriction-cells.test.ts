import { describe, expect, it } from "vitest";
import type { StoredRestriction } from "../../adapter/storage/person-store.ts";
import type { RestrictionGround } from "../../modules/personal-data.ts";
import { restrictionCells } from "./restriction-cells.ts";

const at = (day: number): string => new Date(Date.UTC(2026, 0, day)).toISOString();

const row = (
  ground: RestrictionGround,
  category: string | null,
  day: number,
  by: string,
): StoredRestriction => ({ ground, category, since: at(day), by });

describe("restrictionCells", () => {
  it("reads the rows of a category that several changes restricted as one, since the oldest", () => {
    expect(
      restrictionCells([
        row("legal-claims", "invoices", 3, "r-3"),
        row("legal-claims", "invoices", 1, "r-1"),
        row("legal-claims", "invoices", 2, "r-2"),
        row("objection-pending", "invoices", 4, "r-3"),
      ]),
    ).toEqual([
      { ground: "legal-claims", category: "invoices", since: at(1) },
      { ground: "objection-pending", category: "invoices", since: at(4) },
    ]);
  });

  it("leaves out the categories of a ground restricted as a whole, and keeps those of another", () => {
    expect(
      restrictionCells([
        row("legal-claims", "invoices", 1, "r-1"),
        row("objection-pending", "invoices", 1, "r-1"),
        row("legal-claims", null, 3, "r-3"),
        row("legal-claims", null, 2, "r-2"),
        row("legal-claims", "profile", 4, "r-4"),
      ]),
    ).toEqual([
      { ground: "objection-pending", category: "invoices", since: at(1) },
      { ground: "legal-claims", category: null, since: at(2) },
    ]);
  });
});
