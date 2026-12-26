import { describe, expect, it } from "vitest";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { RECOGNISED_LEGITIMATE_INTERESTS } from "../../modules/uk-gdpr.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { gdpr } from "./gdpr.ts";
import { ukGdpr } from "./uk-gdpr.ts";

const said = {
  basis: "contract",
  retention: "1y",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};
const offences = { ...said, holds: ["criminal-records"] };

const built = buildPersonalCategories({
  retention: null,
  module: {
    laws: ["uk-gdpr"],
    categories: {
      contracted: said,
      obliged: { ...said, basis: "legal-obligation" },
      alarmed: { ...said, basis: "recognised-emergency" },
      insured: { ...said, holds: ["health"], special: { condition: "insurance" } },
      medical: { ...said, holds: ["health"], special: { condition: "public-health" } },
      claimed: { ...said, holds: ["beliefs"], special: { condition: "legal-claims" } },
      agreed: { ...offences, criminal: { authority: "consent" } },
      policed: { ...offences, criminal: { authority: "unlawful-acts" } },
      sued: { ...offences, criminal: { authority: "legal-claims" } },
      judged: { ...offences, criminal: { authority: "judicial-acts" } },
      official: { ...offences, criminal: { authority: "official-authority" } },
      pitched: { ...said, basis: "recognised-crime", processedFor: ["direct-marketing"] },
    },
    automatedDecisions: {
      quote: {
        categories: ["insured", "contracted"],
        logic: "A premium from the cover asked for",
        significance: "What the cover costs",
        consequences: "A quote",
        profiling: false,
        measures: "A person reviews it on request",
        ground: "law",
      },
      sorting: {
        categories: ["obliged"],
        logic: "A queue by date",
        significance: "When it is answered",
        consequences: "A place in the queue",
        profiling: false,
      },
    },
  } as unknown as PersonalDataModule,
});

const category = (name: string) => {
  const found = built.all.find((each) => each.name === name);
  if (found === undefined) throw new Error(`no category ${name}`);
  return found;
};

const KEPT = { obliged: false, request: true, objection: true };
const ENDED = { obliged: false, request: false, objection: false };

describe("what the UK GDPR says of a category", () => {
  it("names the point of article 9(2), the paragraph of Schedule 1 and its policy document", () => {
    expect(ukGdpr.category(category("insured"))).toEqual({
      basis: "contract",
      special: {
        kinds: ["health"],
        condition: "insurance",
        article: "9(2)(g)",
        paragraph: "20",
        policyDocument: { exception: null },
      },
      criminal: null,
      erasureExemptions: [],
    });
    expect(ukGdpr.category(category("medical"))).toMatchObject({
      special: { article: "9(2)(i)", paragraph: "3", policyDocument: null },
      erasureExemptions: [{ exemption: "public-health", article: "17(3)(c)" }],
    });
    expect(ukGdpr.category(category("claimed"))).toMatchObject({
      special: { article: "9(2)(f)", paragraph: null, policyDocument: null },
    });
  });

  it("names the paragraph criminal data are under, none under official authority", () => {
    expect(ukGdpr.category(category("policed")).criminal).toEqual({
      authority: "unlawful-acts",
      paragraph: "10",
      policyDocument: { exception: "disclosing the data to a competent authority" },
    });
    expect(ukGdpr.category(category("official")).criminal).toEqual({
      authority: "official-authority",
      paragraph: null,
      policyDocument: null,
    });
  });

  it("says nothing of the default category", () => {
    expect(ukGdpr.category(built.default)).toEqual({
      basis: null,
      special: null,
      criminal: null,
      erasureExemptions: [],
    });
    expect(ukGdpr.recipientCategory(undefined)).toEqual({ basis: null });
  });
});

describe("what the UK GDPR says of a forgetting", () => {
  it("keeps what the GDPR does, and nothing for a recognised legitimate interest", () => {
    expect(ukGdpr.keeps(category("obliged"))).toEqual({ ...KEPT, obliged: true });
    expect(ukGdpr.keeps(category("claimed"))).toEqual(KEPT);
    expect(ukGdpr.keeps(category("alarmed"))).toEqual(ENDED);
    expect(ukGdpr.keeps(built.default)).toEqual(ENDED);
  });

  it("keeps criminal data on legal claims as it does special data on them, and none on another authority", () => {
    expect(ukGdpr.keeps(category("sued"))).toEqual(KEPT);
    expect(ukGdpr.category(category("sued"))).toMatchObject({
      criminal: { authority: "legal-claims", paragraph: "33" },
      erasureExemptions: [{ exemption: "legal-claims", article: "17(3)(e)" }],
    });
    for (const name of ["judged", "policed", "official", "agreed"]) {
      expect(ukGdpr.keeps(category(name))).toEqual(ENDED);
    }
  });

  it("weighs an objection to a recognised legitimate interest, but one to direct marketing", () => {
    const told = (name: string) => [
      ukGdpr.objectable(category(name)),
      ukGdpr.pendsObjection(category(name)),
    ];
    expect(told("alarmed")).toEqual([true, true]);
    expect(told("pitched")).toEqual([true, false]);
    expect(told("contracted")).toEqual([false, false]);
    expect(ukGdpr.weighed).toEqual([
      ...gdpr.weighed.slice(0, 1),
      ...RECOGNISED_LEGITIMATE_INTERESTS,
      ...gdpr.weighed.slice(1),
    ]);
  });

  it("ends with the consent its criminal data rest on", () => {
    expect(ukGdpr.ends(category("agreed"))).toBe(
      "its criminal data rest on consent, which a withdrawal ends",
    );
    expect(ukGdpr.ends(category("pitched"))).toBe(
      "it is processed for direct-marketing, which an objection stops at once",
    );
    expect(ukGdpr.ends(category("policed"))).toBeNull();
  });
});

describe("the rights an export under the UK GDPR lists", () => {
  const { rights, withheld } = ukGdpr.export({ categories: built, decisions: built.decisions });
  const right = (name: string) => rights.find((each) => each.right === name);

  it("are two to complain, in the Data Protection Act 2018, and none of article 77", () => {
    expect(rights.slice(-2)).toEqual([
      { right: "complaint-to-controller", article: "DPA 2018, section 164A", categories: null },
      { right: "complaint", article: "DPA 2018, section 165", categories: null },
    ]);
    expect(rights.map(({ article }) => article)).not.toContain("77");
    expect(withheld).toEqual([{ reason: "rights-of-others", article: "15(4)" }]);
  });

  it("have a human step in every decision, one a law allows and one on ordinary data included", () => {
    expect(right("human-intervention")).toEqual({
      right: "human-intervention",
      article: "22C",
      categories: ["insured", "contracted", "obliged"],
    });
  });

  it("reach a recognised legitimate interest to object, and criminal data on consent to withdraw it", () => {
    expect(right("objection")?.categories).toEqual(["alarmed", "pitched"]);
    expect(right("withdraw-consent")).toEqual({
      right: "withdraw-consent",
      article: "7(3)",
      categories: ["agreed"],
    });
    // Article 20(1) has no such consent among those it reaches; the contract it is on does.
    expect(right("portability")?.categories).not.toContain("alarmed");
  });
});

it("asks a record by article 30, and names a decision's ground only where it has one", () => {
  expect(ukGdpr.record.article).toBe("30");
  expect(built.decisions.map((decision) => [decision.name, ukGdpr.decision(decision)])).toEqual([
    ["quote", { ground: "law" }],
    ["sorting", { ground: null }],
  ]);
});
