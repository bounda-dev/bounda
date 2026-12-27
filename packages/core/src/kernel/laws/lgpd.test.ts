import { describe, expect, it } from "vitest";
import { LGPD_BASES, LGPD_CONDITIONS } from "../../modules/lgpd.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { lgpd } from "./lgpd.ts";

const said = {
  retention: "1y",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};
const health = { ...said, holds: ["identifiers", "health"] };
const research = { processedFor: ["statistics"], erasureExemption: "research-body" };

const decided = {
  categories: ["sold"],
  logic: "A score",
  significance: "Credit",
  consequences: "None",
  profiling: true,
};

const build = (categories: object, automatedDecisions: object = {}, laws = ["lgpd"]) =>
  buildPersonalCategories({
    retention: null,
    module: { laws, categories, automatedDecisions } as unknown as PersonalDataModule,
  });

const onEach = (prefix: string, category: object, words: readonly string[], as: string) =>
  Object.fromEntries(
    words.map((word) => [
      `${prefix}-${word}`,
      { ...category, [as]: as === "special" ? { condition: word } : word },
    ]),
  );

const built = build(
  {
    sold: { ...said, basis: "contract" },
    ...onEach("basis", said, LGPD_BASES, "basis"),
    ...onEach("special", health, LGPD_CONDITIONS, "special"),
    study: { ...said, basis: "contract", ...research },
    trial: { ...health, special: { condition: "health-care" }, ...research },
    twice: { ...said, basis: "research-body", ...research },
    face: {
      ...said,
      holds: ["biometric-not-identifying"],
      special: { condition: "authentication-fraud-prevention" },
    },
  },
  { scoring: decided, again: { ...decided, categories: ["sold", "face"] } },
);

const category = (name: string) => {
  const found = built.of(name);
  if (found === undefined) throw new Error(`no category ${name}`);
  return found;
};

const refusal = (category: object, decision?: object, laws?: string[]): string | null => {
  try {
    build(
      { used: { ...said, ...category } },
      decision === undefined ? {} : { scoring: decision },
      laws,
    );
  } catch (error) {
    return (error as Error).message;
  }
  return null;
};

const AT = 'bounda.personal-data.ts: category "used"';

describe("what the LGPD says of a category", () => {
  it("says a basis of ordinary data, and the condition in its place of sensitive data", () => {
    expect(lgpd.category(category("sold"))).toEqual({
      basis: "contract",
      sensitive: null,
      erasureExemptions: [],
    });
    expect(lgpd.category(category("face"))).toEqual({
      basis: null,
      sensitive: {
        kinds: ["biometric-not-identifying"],
        condition: "authentication-fraud-prevention",
        article: "11(II)(g)",
      },
      erasureExemptions: [],
    });
    expect(lgpd.category(built.default)).toEqual({
      basis: null,
      sensitive: null,
      erasureExemptions: [],
    });
  });

  it("names the article of each condition", () => {
    expect(
      LGPD_CONDITIONS.map((word) => {
        const { sensitive } = lgpd.category(category(`special-${word}`));
        return [sensitive?.condition, sensitive?.article, sensitive?.kinds];
      }),
    ).toEqual([
      ["explicit-consent", "11(I)", ["health"]],
      ["legal-obligation", "11(II)(a)", ["health"]],
      ["public-policy", "11(II)(b)", ["health"]],
      ["research-body", "11(II)(c)", ["health"]],
      ["legal-claims", "11(II)(d)", ["health"]],
      ["contract-rights", "11(II)(d)", ["health"]],
      ["vital-interests", "11(II)(e)", ["health"]],
      ["health-care", "11(II)(f)", ["health"]],
      ["authentication-fraud-prevention", "11(II)(g)", ["health"]],
    ]);
  });

  it("keeps past a forgetting an obligation, research, claims and a public policy, and only that", () => {
    const kept = Object.fromEntries(
      built.all.flatMap((each) => {
        const { erasureExemptions } = lgpd.category(each);
        const { obliged, request, objection } = lgpd.keeps(each);
        expect(request, each.name).toBe(erasureExemptions.length > 0);
        expect(objection, each.name).toBe(request);
        return request
          ? [
              [
                each.name,
                `${obliged ? "obliged: " : ""}${erasureExemptions.map((one) => `${one.exemption} ${one.article}`).join()}`,
              ],
            ]
          : [];
      }),
    );
    expect(kept).toEqual({
      "basis-legal-obligation": "obliged: legal-obligation 16(I)",
      "basis-public-policy": "public-policy 7(III)",
      "basis-research-body": "research-body 16(II)",
      "basis-legal-claims": "legal-claims 7(VI)",
      "special-legal-obligation": "obliged: legal-obligation 16(I)",
      "special-public-policy": "public-policy 11(II)(b)",
      "special-research-body": "research-body 16(II)",
      "special-legal-claims": "legal-claims 11(II)(d)",
      study: "research-body 16(II)",
      trial: "research-body 16(II)",
      twice: "research-body 16(II)",
    });
  });

  it("ends on a consent withdrawn alone, and weighs no objection", () => {
    const ends = built.all.flatMap((each) => {
      expect(lgpd.objectable(each), each.name).toBe(false);
      expect(lgpd.pendsObjection(each), each.name).toBe(false);
      const why = lgpd.ends(each);
      return why === null ? [] : [[each.name, why]];
    });
    expect(ends).toEqual([
      ["basis-consent", "it is on consent, which a withdrawal ends"],
      [
        "special-explicit-consent",
        "its sensitive personal data rest on explicit-consent, which a withdrawal ends",
      ],
    ]);
  });

  it("says its basis or its condition to a recipient, none for a category the app no longer has", () => {
    expect(lgpd.recipientCategory(category("sold"))).toEqual({
      basis: "contract",
      condition: null,
    });
    expect(lgpd.recipientCategory(category("trial"))).toEqual({
      basis: null,
      condition: "health-care",
    });
    expect(lgpd.recipientCategory(undefined)).toEqual({ basis: null, condition: null });
  });
});

describe("the rights under the LGPD", () => {
  const rightsOver = (names: readonly string[], decisions = built.decisions) =>
    lgpd.export({
      categories: {
        all: names.map(category),
        declared: names.filter((name) => name !== "default").map(category),
      },
      decisions,
    }).rights;

  it("reach each what the law gives them over", () => {
    expect(
      rightsOver([
        "default",
        "sold",
        "basis-consent",
        "special-explicit-consent",
        "special-legal-claims",
        "special-contract-rights",
      ]),
    ).toEqual([
      { right: "confirmation", article: "18(I)", categories: null },
      { right: "access", article: "18(II)", categories: null },
      { right: "rectification", article: "18(III)", categories: null },
      { right: "anonymisation-blocking-or-erasure", article: "18(IV)", categories: null },
      { right: "portability", article: "18(V)", categories: null },
      {
        right: "erasure",
        article: "18(VI)",
        categories: ["default", "basis-consent", "special-explicit-consent"],
      },
      { right: "disclosure-information", article: "18(VII)", categories: null },
      {
        right: "withdraw-consent",
        article: "18(IX)",
        categories: ["basis-consent", "special-explicit-consent"],
      },
      {
        right: "objection",
        article: "18, §2",
        categories: ["default", "sold", "special-legal-claims", "special-contract-rights"],
      },
      {
        right: "electronic-copy",
        article: "19, §3",
        categories: [
          "default",
          "sold",
          "basis-consent",
          "special-explicit-consent",
          "special-contract-rights",
        ],
      },
      { right: "decision-review", article: "20", categories: ["sold", "face"] },
      { right: "complaint", article: "18, §1", categories: null },
      { right: "complaint-to-consumer-body", article: "18, §8", categories: null },
    ]);
  });

  it("leave out what reaches no category", () => {
    expect(rightsOver(["trial"], []).map(({ right }) => right)).toEqual([
      "confirmation",
      "access",
      "rectification",
      "anonymisation-blocking-or-erasure",
      "portability",
      "disclosure-information",
      "objection",
      "complaint",
      "complaint-to-consumer-body",
    ]);
    expect(rightsOver(["basis-consent"], []).map(({ right }) => right)).not.toContain("objection");
  });
});

describe("a declaration under the LGPD", () => {
  it("asks ordinary data for a basis of its own", () => {
    const refused = `${AT} must name its basis, one of "consent", "legal-obligation", "public-policy", "research-body", "contract", "legal-claims", "vital-interests", "health-care", "legitimate-interests", "credit-protection"`;
    expect(refusal({})).toBe(refused);
    expect(refusal({ basis: "public-task" })).toBe(refused);
  });

  it("asks sensitive data for a condition, and takes no basis beside it", () => {
    const refused = `${AT} holds "health", sensitive personal data (article 5(II)), and must name in special: { condition } the condition of article 11 it processes them on, one of "explicit-consent", "legal-obligation", "public-policy", "research-body", "legal-claims", "contract-rights", "vital-interests", "health-care", "authentication-fraud-prevention"`;
    for (const special of [undefined, "health-care", { condition: "public-health" }]) {
      expect(refusal({ holds: ["health"], special })).toBe(refused);
    }
    expect(
      refusal({ holds: ["health"], basis: "contract", special: { condition: "health-care" } }),
    ).toBe(
      `${AT} gives its basis, which no law the app is under reads beside the condition in special: leave basis out`,
    );
  });

  it("refuses a condition nothing it holds asks for, and an authority", () => {
    expect(refusal({ basis: "contract", special: { condition: "health-care" } })).toBe(
      `${AT} gives special, while its holds names no sensitive personal data (article 5(II)): leave special out, or add to holds what it contains, at least one of "ethnicity", "beliefs", "political-views", "union-membership", "health", "health-ids", "genetic", "biometric", "sexuality", "biometric-not-identifying"`,
    );
    expect(
      refusal({ basis: "contract", holds: ["criminal-records"], criminal: { authority: "law" } }),
    ).toBe(`${AT} gives its criminal, which no law the app is under has: leave criminal out`);
  });

  it("refuses an exemption it has not, on consent, or for research without the purpose", () => {
    expect(refusal({ basis: "contract", erasureExemption: "legal-claims" })).toBe(
      `${AT} must name as its erasureExemption one of "research-body"`,
    );
    const consented = `${AT} is on consent, which a withdrawal ends, and cannot claim an erasureExemption`;
    expect(refusal({ basis: "consent", ...research })).toBe(consented);
    expect(
      refusal({ holds: ["health"], special: { condition: "explicit-consent" }, ...research }),
    ).toBe(consented);
    for (const processedFor of [undefined, ["archiving-in-the-public-interest"]]) {
      expect(refusal({ basis: "contract", ...research, processedFor })).toBe(
        `${AT} claims research-body (article 16(II)), which needs one of "scientific-or-historical-research", "statistics" in processedFor`,
      );
    }
    expect(
      refusal({
        basis: "contract",
        ...research,
        processedFor: ["scientific-or-historical-research"],
      }),
    ).toBeNull();
  });

  it("asks a decision for no ground, and refuses one given it", () => {
    const decision = { ...decided, categories: ["used"] };
    const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';
    expect(built.decisions.map((each) => lgpd.decision(each))).toEqual([
      { ground: null },
      { ground: null },
    ]);
    expect(refusal({ basis: "contract" }, { ...decision, ground: "contract" })).toBe(
      `${DECISION} gives its ground, which no law the app is under has: leave ground out`,
    );
    const both = ["gdpr", "lgpd"];
    expect(refusal({ basis: "contract" }, { ...decision, ground: "contract" }, both)).toBeNull();
    expect(
      refusal({ basis: "contract" }, { ...decision, ground: { lgpd: "contract" } }, both),
    ).toBe(`${DECISION} gives its ground for lgpd, which has no ground of its own: leave lgpd out`);
  });
});

describe("a declaration under the GDPR and the LGPD", () => {
  const under = (category: object) => refusal(category, undefined, ["gdpr", "lgpd"]);
  const claims = { gdpr: { condition: "made-public" }, lgpd: { condition: "legal-claims" } };

  it("reads a basis given alone for the GDPR only where the data is sensitive", () => {
    const both = build({ claims: { ...health, basis: "contract", special: claims } }, {}, [
      "gdpr",
      "lgpd",
    ]).of("claims");
    expect(both?.under).toMatchObject({
      gdpr: { basis: "contract" },
      lgpd: { basis: null, special: { condition: "legal-claims" } },
    });
    expect(
      under({
        holds: ["health"],
        basis: { gdpr: "contract", lgpd: "contract" },
        special: claims,
      }),
    ).toBe(
      `${AT} gives its basis for lgpd, which reads the condition in special in its place: leave lgpd out`,
    );
  });

  it("has a rule of one law given under its name, as a basis and as a condition", () => {
    for (const word of ["legal-obligation", "public-policy"]) {
      expect(under({ basis: word })).toContain(`gives its basis "${word}" alone, which rests on`);
      expect(
        under({
          basis: "contract",
          holds: ["biometric-not-identifying"],
          special: { condition: word },
        }),
      ).toContain(`gives its special "${word}" alone, which rests on`);
    }
  });

  it("asks not-identifying biometric data for a condition under the LGPD alone", () => {
    const face = { basis: "contract", holds: ["biometric-not-identifying"] };
    expect(under({ ...face, special: { lgpd: { condition: "explicit-consent" } } })).toBeNull();
    expect(under(face)).toContain(
      `${AT}, under lgpd, holds "biometric-not-identifying", sensitive personal data`,
    );
  });

  it("finds what one requires kept and the other ends, and a claim the other undoes", () => {
    expect(
      under({
        holds: ["health"],
        basis: { gdpr: "legal-obligation" },
        special: { gdpr: { condition: "made-public" }, lgpd: { condition: "explicit-consent" } },
      }),
    ).toBe(
      `${AT} must be kept under gdpr, while under lgpd its sensitive personal data rest on explicit-consent, which a withdrawal ends: declare two categories`,
    );
    const claimed = { processedFor: ["statistics"], erasureExemption: { lgpd: "research-body" } };
    expect(under({ basis: "contract", ...claimed })).toContain(
      "claims an erasureExemption under lgpd, while gdpr does not keep it",
    );
    expect(
      under({
        basis: "contract",
        ...claimed,
        erasureExemption: { gdpr: "archiving-research-or-statistics", lgpd: "research-body" },
      }),
    ).toBeNull();
    expect(
      under({
        basis: "legal-claims",
      }),
    ).toContain(`${AT}, under gdpr, must name its basis`);
  });
});
