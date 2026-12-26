import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import {
  SCHEDULE_1_PART_1,
  SCHEDULE_1_PART_2,
  SCHEDULE_1_PART_3,
  UK_CRIMINAL_DATA_AUTHORITIES,
  UK_LEGAL_BASES,
  UK_SPECIAL_CATEGORY_CONDITIONS,
  UK_SUBSTANTIAL_PUBLIC_INTERESTS,
} from "../../modules/uk-gdpr.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { criminalUnderSchedule1, specialUnderSchedule1 } from "./uk-gdpr-declaration.ts";

const said = {
  basis: "contract",
  retention: "1y",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};
const holding = (...holds: readonly string[]) => ({ ...said, holds });
const on = (condition: string, ...holds: readonly string[]) => ({
  ...holding(...(holds.length === 0 ? ["health"] : holds)),
  special: { condition },
});
const under = (authority: string) => ({ ...holding("criminal-records"), criminal: { authority } });

const built = (categories: object, automatedDecisions: object = {}, laws = ["uk-gdpr"]) =>
  buildPersonalCategories({
    retention: null,
    module: { laws, categories, automatedDecisions } as unknown as PersonalDataModule,
  });

const refusal = (...args: Parameters<typeof built>): string | null => {
  try {
    built(...args);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    return (error as Error).message;
  }
  return null;
};

const AT = 'bounda.personal-data.ts: category "used"';
const one = (category: object) => refusal({ used: category });

describe("the vocabulary of the UK GDPR", () => {
  it("has a word for each condition of Schedule 1, by its paragraph", () => {
    const paragraphs = (part: Readonly<Record<string, { readonly paragraph: string }>>) =>
      Object.values(part).map(({ paragraph }) => Number(paragraph));
    const from = (first: number, last: number) =>
      Array.from({ length: last - first + 1 }, (_, index) => first + index);
    expect(paragraphs(SCHEDULE_1_PART_1)).toEqual(from(1, 4));
    expect(paragraphs(SCHEDULE_1_PART_2)).toEqual(from(6, 28));
    expect(paragraphs(SCHEDULE_1_PART_3)).toEqual(from(29, 35));
  });

  it("adds the recognised legitimate interests to the bases, and has no substantial public interest unnamed", () => {
    expect(UK_LEGAL_BASES).toHaveLength(11);
    expect(UK_SPECIAL_CATEGORY_CONDITIONS).toHaveLength(9 + 23);
    expect(UK_SPECIAL_CATEGORY_CONDITIONS).not.toContain("substantial-public-interest");
  });

  it("leaves out of the authorities the conditions for certain special categories alone, but insurance", () => {
    expect(
      UK_SUBSTANTIAL_PUBLIC_INTERESTS.filter(
        (interest) => !(UK_CRIMINAL_DATA_AUTHORITIES as readonly string[]).includes(interest),
      ),
    ).toEqual([
      "equality-monitoring",
      "senior-diversity",
      "disability-or-condition-support",
      "economic-well-being",
      "occupational-pensions",
      "political-parties",
    ]);
    expect(new Set(UK_CRIMINAL_DATA_AUTHORITIES).size).toBe(1 + 4 + 17 + 7);
  });

  it("names the paragraph and the policy document a word is held to, as special or as criminal data", () => {
    expect(specialUnderSchedule1("legal-claims")).toBeNull();
    expect(criminalUnderSchedule1("legal-claims")).toMatchObject({ paragraph: "33" });
    expect(criminalUnderSchedule1("official-authority")).toBeNull();
    expect(specialUnderSchedule1("public-health")).toMatchObject({
      paragraph: "3",
      policyDocument: null,
    });
    expect(criminalUnderSchedule1("unlawful-acts")).toMatchObject({
      paragraph: "10",
      policyDocument: { exception: "disclosing the data to a competent authority" },
    });
  });
});

describe("a category under the UK GDPR", () => {
  it.each(UK_LEGAL_BASES)("may be on %s", (basis) => {
    expect(one({ ...said, basis })).toBeNull();
  });

  it.each(UK_SPECIAL_CATEGORY_CONDITIONS)("may hold special categories of data on %s", (word) => {
    const holds = specialUnderSchedule1(word)?.only ?? ["health", "political-views"];
    const processedFor = ["archiving-in-the-public-interest"];
    expect(one({ ...on(word, ...holds), processedFor })).toBeNull();
  });

  it.each(UK_CRIMINAL_DATA_AUTHORITIES)("may hold criminal data under %s", (word) => {
    const processedFor = ["statistics"];
    expect(one({ ...under(word), processedFor })).toBeNull();
  });

  it("refuses a word that is another law's alone, listing its own", () => {
    expect(one(on("substantial-public-interest"))).toContain(
      `${AT} holds "health", special categories of data (article 9), and must name in special: { condition } the condition of article 9(2) it processes them on, one of "explicit-consent"`,
    );
    expect(one(under("law"))).toContain(
      `${AT} holds "criminal-records" and must name in criminal: { authority } the authority of article 10 it processes them under, one of "official-authority"`,
    );
    expect(refusal({ used: { ...said, basis: "recognised-crime" } }, {}, ["gdpr"])).toContain(
      `${AT} must name its basis, one of "consent"`,
    );
  });

  it("refuses a condition on data it is not for, naming the paragraph that limits it", () => {
    expect(one(on("political-parties", "health"))).toBe(
      `${AT} holds "health" on "political-parties", a condition for "political-views" alone (Data Protection Act 2018, schedule 1, paragraph 22): give another condition, or hold them in a category of their own`,
    );
    expect(one(on("economic-well-being", "health", "genetic", "beliefs"))).toBe(
      `${AT} holds "genetic", "beliefs" on "economic-well-being", a condition for "health", "health-ids" alone (Data Protection Act 2018, schedule 1, paragraph 19): give another condition, or hold them in a category of their own`,
    );
    // What is no special category of data is none of the condition's business.
    expect(one(on("senior-diversity", "ethnicity", "identifiers", "location"))).toBeNull();
  });

  it("asks for the purpose of archiving, research or statistics, by article 84B, of special and of criminal data", () => {
    const word = "archiving-research-or-statistics";
    const purposes =
      '"archiving-in-the-public-interest", "scientific-or-historical-research", "statistics"';
    expect(one(on(word))).toBe(
      `${AT} holds special categories of data on ${word} and must name the purpose of article 84B it serves in processedFor, one of ${purposes}`,
    );
    expect(one(under(word))).toBe(
      `${AT} holds criminal data under ${word} and must name the purpose of article 84B it serves in processedFor, one of ${purposes}`,
    );
    expect(one({ ...under(word), processedFor: ["direct-marketing"] })).toContain("article 84B");
  });

  it("refuses criminal data on consent in a category kept past a forgetting", () => {
    const kept = `, and cannot rest its criminal data on consent, which a withdrawal ends`;
    expect(one({ ...under("consent"), basis: "legal-obligation" })).toBe(
      `${AT} is kept past a forgetting (legal-obligation)${kept}`,
    );
    expect(
      one({
        ...under("consent"),
        processedFor: ["statistics"],
        erasureExemption: "archiving-research-or-statistics",
      }),
    ).toBe(`${AT} is kept past a forgetting (archiving-research-or-statistics)${kept}`);
    expect(one(under("consent"))).toBeNull();
    expect(one({ ...under("judicial-acts"), basis: "legal-obligation" })).toBeNull();
  });

  it("refuses one the GDPR requires kept while the criminal data rest on consent under the UK GDPR", () => {
    expect(
      refusal(
        {
          used: {
            ...holding("criminal-records"),
            basis: { gdpr: "legal-obligation", "uk-gdpr": "contract" },
            criminal: {
              gdpr: { authority: "law" },
              "uk-gdpr": { authority: "consent" },
            },
          },
        },
        {},
        ["gdpr", "uk-gdpr"],
      ),
    ).toBe(
      `${AT} must be kept under gdpr, while under uk-gdpr its criminal data rest on consent, which a withdrawal ends: declare two categories`,
    );
  });
});

const scoring = {
  categories: ["used"],
  logic: "A score",
  significance: "Whether credit is given",
  consequences: "Credit, or none",
  profiling: true,
};
const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';
const decided = (category: object, given: object = {}, others: object = {}) =>
  refusal(
    { used: category, ...others },
    { scoring: { ...scoring, categories: ["used", ...Object.keys(others)], ...given } },
  );

describe("an automated decision under the UK GDPR", () => {
  it("takes no ground on ordinary data, and refuses one", () => {
    expect(decided(said)).toBeNull();
    expect(decided(said, { ground: "contract" })).toBe(
      `${DECISION} gives a ground, while it decides on no special categories of data, which alone need one (article 22B): leave ground out`,
    );
  });

  it("needs one on special categories of data", () => {
    expect(decided(on("insurance"))).toBe(
      `${DECISION} decides on special categories of data and must name its ground, one of "contract", "law", "explicit-consent"`,
    );
    expect(decided(on("insurance"), { ground: "whim" })).toContain("must name its ground");
  });

  it("rests on contract or law only where the condition is of a substantial public interest", () => {
    for (const ground of ["contract", "law"]) {
      expect(decided(on("insurance"), { ground })).toBeNull();
      expect(decided(on("explicit-consent"), { ground })).toBe(
        `${DECISION} is on ${ground} and decides on special categories of data of "used", processed on "explicit-consent"; article 22B(3) allows it only on a condition of substantial public interest, one of ${UK_SUBSTANTIAL_PUBLIC_INTERESTS.map((word) => `"${word}"`).join(", ")}`,
      );
    }
    // A category of ordinary data beside it is held to nothing.
    expect(decided(said, { ground: "law" }, { medical: on("insurance") })).toBeNull();
  });

  it("rests on explicit consent only where the person consented to all it decides on", () => {
    const ground = "explicit-consent";
    const medical = on("explicit-consent");
    expect(decided(medical, { ground })).toBeNull();
    expect(decided({ ...said, basis: "consent" }, { ground }, { medical })).toBeNull();
    const refused = (name: string) =>
      `${DECISION} is on explicit-consent and decides on "${name}", which the person did not consent to; article 22B(2) asks for consent to all the data it decides on: consent for its basis, or explicit-consent for the condition of its special categories of data`;
    expect(decided(said, { ground }, { medical })).toBe(refused("used"));
    expect(decided({ ...on("insurance"), basis: "consent" }, { ground }, { medical })).toBe(
      refused("used"),
    );
  });

  it("is refused on data processed on a recognised legitimate interest, whatever its ground", () => {
    const refused = `${DECISION} decides on "used", which is on recognised-crime; no decision is made by automated means alone on data processed on a recognised legitimate interest (article 22B(4))`;
    const crime = { basis: "recognised-crime" };
    expect(decided({ ...said, ...crime })).toBe(refused);
    expect(decided({ ...on("explicit-consent"), ...crime }, { ground: "explicit-consent" })).toBe(
      refused,
    );
  });
});

describe("an automated decision under the GDPR and the UK GDPR", () => {
  const both = (category: object, ground: unknown) => {
    const given = ground === undefined ? {} : { ground };
    return refusal({ used: category }, { scoring: { ...scoring, ...given } }, ["gdpr", "uk-gdpr"]);
  };

  it("gives on ordinary data the ground the GDPR asks, alone or under its name", () => {
    expect(both(said, "contract")).toBeNull();
    expect(both(said, { gdpr: "law" })).toBeNull();
    expect(both(said, undefined)).toBe(
      `${DECISION}, under gdpr, must name its ground, one of "contract", "law", "explicit-consent"`,
    );
    expect(both(said, { gdpr: "law", "uk-gdpr": "contract" })).toBe(
      `${DECISION} gives its ground for uk-gdpr, which asks none of a decision on no special categories of data: leave uk-gdpr out`,
    );
  });

  it("answers for both on special categories of data", () => {
    const measures = "A person reviews it";
    const special = {
      gdpr: { condition: "explicit-consent" },
      "uk-gdpr": { condition: "insurance" },
    };
    const medical = { ...holding("health"), special };
    const decide = (ground: unknown) =>
      refusal({ used: medical }, { scoring: { ...scoring, measures, ground } }, [
        "gdpr",
        "uk-gdpr",
      ]);
    expect(decide({ gdpr: "explicit-consent", "uk-gdpr": "contract" })).toBeNull();
    expect(decide({ gdpr: "explicit-consent" })).toBe(
      `${DECISION} gives its ground under gdpr and leaves uk-gdpr unanswered: add uk-gdpr, or otherwise for the laws not named`,
    );
    expect(decide("explicit-consent")).toContain(
      `${DECISION}, under uk-gdpr, is on explicit-consent`,
    );
  });
});
