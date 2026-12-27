import { describe, expect, it } from "vitest";
import type { DeclaredDecision, PersonalCategory } from "../personal-data/categories.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { lawSaying } from "../test-support.ts";
import { gdprReading } from "./gdpr.ts";
import type { GdprReading } from "./gdpr-declaration.ts";
import { decisionUnderLaws, exemptionsKeeping, lawOf, statedUnder } from "./law.ts";

// The name of a law Bounda does not admit.
const NAME = "own" as "gdpr";

const fallback: PersonalCategory = {
  ...buildPersonalCategories({ module: undefined, retention: null }).default,
  under: { own: gdprReading.undeclared },
};

const OWN = { basis: "consent", special: null, criminal: null, erasureExemption: null } as const;
const OTHERS = { ...OWN, basis: "legal-obligation" } as const;

// A category two laws read apart, and what the law named `own` sees of it.
const category: PersonalCategory = {
  ...fallback,
  name: "orders",
  under: { own: OWN, other: OTHERS },
};
const { under: _under, ...declared } = category;
const seen = { ...declared, ...OWN };

const decision: DeclaredDecision = {
  name: "scoring",
  categories: ["orders"],
  logic: "A score",
  significance: "Credit",
  consequences: "None",
  profiling: true,
  under: { own: "contract", other: "law" },
};
const { under: _grounds, ...made } = decision;
const decided = { ...made, ground: "contract" };

// The law named `own` whose reading notes what each of its functions is handed.
const asked = () => {
  const handed: Record<string, unknown> = {};
  const noting =
    <Key extends keyof GdprReading>(key: Key) =>
    (...args: unknown[]) => {
      handed[key] = args;
      return (gdprReading[key] as (...given: unknown[]) => unknown)(...args);
    };
  const law = lawOf(NAME, {
    ...gdprReading,
    readDecision: noting("readDecision") as GdprReading["readDecision"],
    keeps: noting("keeps") as GdprReading["keeps"],
    ends: noting("ends") as GdprReading["ends"],
    objectable: noting("objectable") as GdprReading["objectable"],
    pendsObjection: noting("pendsObjection") as GdprReading["pendsObjection"],
    category: noting("category") as GdprReading["category"],
    decision: noting("decision") as GdprReading["decision"],
    recipientCategory: noting("recipientCategory") as GdprReading["recipientCategory"],
    export: noting("export") as GdprReading["export"],
  });
  return { law, handed };
};

describe("lawOf", () => {
  it("is the reading under the name it is given", () => {
    const law = lawOf(NAME, gdprReading);
    expect(law.name).toBe("own");
    expect(law).toMatchObject({
      fields: gdprReading.fields,
      undeclared: gdprReading.undeclared,
      readCategory: gdprReading.readCategory,
      recipient: gdprReading.recipient,
      store: gdprReading.store,
      record: gdprReading.record,
      findings: gdprReading.findings,
    });
  });

  it("hands each thing it is asked of a category what the declaration gave under its name", () => {
    const { law, handed } = asked();
    expect(law.keeps(category)).toEqual({ obliged: false, request: false, objection: false });
    expect(law.ends(category)).toBe("it is on consent, which a withdrawal ends");
    expect(law.objectable(category)).toBe(false);
    expect(law.pendsObjection(category)).toBe(false);
    expect(law.category(category)).toMatchObject({ basis: "consent" });
    expect(law.recipientCategory(category)).toMatchObject({ basis: "consent" });
    for (const key of ["keeps", "ends", "objectable", "pendsObjection", "category"]) {
      expect(handed[key], key).toEqual([seen]);
    }
    expect(handed.recipientCategory).toEqual([seen]);
    law.recipientCategory(undefined);
    expect(handed.recipientCategory).toEqual([undefined]);
  });

  it("reads another law's values under that law's name alone", () => {
    const other = lawSaying("other", {});
    expect(other.keeps(category)).toEqual({ obliged: true, request: true, objection: true });
    expect(other.ends(category)).toBeNull();
    expect(other.category(category)).toMatchObject({ basis: "legal-obligation" });
  });

  it("hands a decision its ground under the law's name, and the categories as the law sees them", () => {
    const { law, handed } = asked();
    expect(law.decision(decision)).toMatchObject({ ground: "contract" });
    expect(handed.decision).toEqual([decided]);
    const args = { ground: "law", about: undefined, measures: undefined, at: "automated decision" };
    expect(law.readDecision({ ...args, categories: [category, fallback] })).toBe("law");
    const { under: _none, ...bare } = fallback;
    const defaulted = { ...bare, ...gdprReading.undeclared };
    expect(handed.readDecision).toEqual([{ ...args, categories: [seen, defaulted] }]);
    law.export({
      categories: { all: [category, fallback], declared: [category] },
      decisions: [decision],
    });
    expect(handed.export).toEqual([
      { categories: { all: [seen, defaulted], declared: [seen] }, decisions: [decided] },
    ]);
  });
});

describe("statedUnder", () => {
  it("is what each law says in its own words, by its name", () => {
    const other = lawSaying("other", { record: { article: "5", withheld: [] } });
    expect(
      statedUnder<"record">([lawOf(NAME, gdprReading), other], ({ record }) => record),
    ).toEqual({
      own: { article: "30", withheld: [{ reason: "rights-of-others", article: "15(4)" }] },
      other: { article: "5", withheld: [] },
    });
    expect(
      statedUnder<"recipientCategory">([other], (law) => law.recipientCategory(category)),
    ).toEqual({
      other: { basis: "legal-obligation" },
    });
  });
});

describe("decisionUnderLaws", () => {
  it("tells a decision with what each law says of it, without what the declaration gave them", () => {
    const told = decisionUnderLaws([lawOf(NAME, gdprReading), lawSaying("other", {})], decision);
    expect(told).toEqual({
      ...made,
      laws: {
        own: gdprReading.decision({ ...made, ground: "contract" }),
        other: gdprReading.decision({ ...made, ground: "law" }),
      },
    });
    expect(told).not.toHaveProperty("under");
  });
});

describe("exemptionsKeeping", () => {
  const exemptions = [{ exemption: "legal-claims" }];
  const left = (request: boolean) => ({ survives: { request, objection: false, tenant: false } });

  it("is what a law spares of a category a forgetting keeps, and nothing of one it erases", () => {
    expect(exemptionsKeeping(left(true), exemptions)).toBe(exemptions);
    expect(exemptionsKeeping(left(false), exemptions)).toEqual([]);
  });
});
