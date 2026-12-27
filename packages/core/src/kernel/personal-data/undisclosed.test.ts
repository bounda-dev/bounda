import { describe, expect, it } from "vitest";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import { gdpr } from "../laws/gdpr.ts";
import { lawSaying } from "../test-support.ts";
import { mixed, undisclosedUnder } from "./undisclosed.ts";

const silent = lawSaying("silent", { undisclosedKinds: ["bank-or-card-numbers", "credentials"] });

describe("mixed", () => {
  it("tells the law that never discloses some of what a category holds and may disclose the rest", () => {
    expect(mixed([gdpr, silent], ["credentials", "identifiers", "health"])).toEqual({
      law: silent,
      why: 'holds "credentials", which silent never discloses in an export, beside "identifiers", "health": declare two categories',
    });
  });

  it.each([
    ["none it never discloses", ["identifiers", "health"]],
    ["nothing else", ["credentials", "bank-or-card-numbers"]],
    ["nothing", []],
  ] as const)("is none for a category that holds %s", (_, holds) => {
    expect(mixed([gdpr, silent], holds)).toBeNull();
  });
});

describe("undisclosedUnder", () => {
  const held: Readonly<Record<string, readonly PersonalDataKind[] | null>> = {
    default: null,
    contact: ["identifiers"],
    cards: ["bank-or-card-numbers"],
    both: ["identifiers", "credentials"],
  };
  const categories = {
    of: (name: string) => (name in held ? { name, holds: held[name] } : undefined),
  } as never;

  it("is none under laws that disclose every kind", () => {
    expect(undisclosedUnder({ categories, laws: [gdpr] })).toBeNull();
  });

  it("holds back a category with any such kind, and one only newer code declares", () => {
    const undisclosed = undisclosedUnder({ categories, laws: [gdpr, silent] });
    expect(
      ["default", "contact", "cards", "both", "unknown"].map((name) => undisclosed?.now(name)),
    ).toEqual([false, false, true, true, true]);
  });

  it("tells a category that ever held such a kind, whatever it holds now", () => {
    const recorded = { contact: ["credentials", "identifiers"], default: ["identifiers"] };
    const undisclosed = undisclosedUnder({ categories, laws: [silent], recorded });
    const names = ["default", "contact", "cards", "unknown"];
    expect(names.map((name) => undisclosed?.ever(name))).toEqual([false, true, true, true]);
    expect(undisclosed?.now("contact")).toBe(false);
  });
});
