import { describe, expect, it } from "vitest";
import { FADP_BASES, FADP_SENSITIVE_KINDS } from "../../modules/fadp.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { fadp } from "./fadp.ts";

const said = {
  retention: "1y",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};

const decided = {
  categories: ["contracted"],
  logic: "A score",
  significance: "Credit",
  consequences: "None",
  profiling: true,
};

const build = (categories: object, automatedDecisions: object = {}, laws = ["fadp"]) =>
  buildPersonalCategories({
    retention: null,
    module: { laws, categories, automatedDecisions } as unknown as PersonalDataModule,
  });

const built = build(
  {
    contracted: { ...said, basis: "contract" },
    agreed: { ...said, basis: "consent" },
    obliged: { ...said, basis: "legal-obligation" },
    weighed: { ...said, basis: "legitimate-interests", processedFor: ["direct-marketing"] },
    silent: { ...said, holds: ["health", "criminal-records", "purchases"] },
    disputed: { ...said, basis: "contract", erasureExemption: "legal-claims" },
    epidemic: { ...said, erasureExemption: "public-interest" },
    archive: {
      ...said,
      processedFor: ["statistics"],
      erasureExemption: "archiving-research-or-statistics",
    },
  },
  {
    scoring: decided,
    contract: { ...decided, categories: ["obliged"], ground: "contract" },
    consented: { ...decided, categories: ["agreed"], ground: "explicit-consent" },
  },
);

const category = (name: string) => {
  const found = built.of(name);
  if (found === undefined) throw new Error(`no category ${name}`);
  return found;
};

const refusal = (category: object, decision?: object): string | null => {
  try {
    build({ used: { ...said, ...category } }, decision === undefined ? {} : { scoring: decision });
  } catch (error) {
    return (error as Error).message;
  }
  return null;
};

describe("what the FADP says of a category", () => {
  it("deduces the sensitive data from what it holds, and asks nothing of it", () => {
    expect(fadp.category(category("silent"))).toEqual({
      basis: null,
      sensitive: { kinds: ["health", "criminal-records"] },
      erasureExemptions: [],
    });
    expect(fadp.category(category("contracted"))).toEqual({
      basis: "contract",
      sensitive: null,
      erasureExemptions: [],
    });
    expect(fadp.category(built.default)).toEqual({
      basis: null,
      sensitive: null,
      erasureExemptions: [],
    });
    expect(FADP_SENSITIVE_KINDS).toEqual(
      expect.arrayContaining(["administrative-sanctions", "social-assistance", "intimate-life"]),
    );
  });

  it("names the article of what keeps it", () => {
    const exemptions = (name: string) => fadp.category(category(name)).erasureExemptions;
    expect(exemptions("obliged")).toEqual([{ exemption: "legal-obligation", article: "31(1)" }]);
    expect(exemptions("disputed")).toEqual([{ exemption: "legal-claims", article: "31(1)" }]);
    expect(exemptions("epidemic")).toEqual([{ exemption: "public-interest", article: "31(1)" }]);
    expect(exemptions("archive")).toEqual([
      { exemption: "archiving-research-or-statistics", article: "31(2)(e)" },
    ]);
  });

  it("keeps past a forgetting what an obligation or an exemption keeps, and only that", () => {
    const ENDED = { obliged: false, request: false, objection: false };
    for (const name of ["contracted", "agreed", "weighed", "silent", "default"]) {
      expect(fadp.keeps(category(name)), name).toEqual(ENDED);
    }
    for (const name of ["disputed", "epidemic", "archive"]) {
      expect(fadp.keeps(category(name)), name).toEqual({
        ...ENDED,
        request: true,
        objection: true,
      });
    }
    expect(fadp.keeps(category("obliged"))).toEqual({
      obliged: true,
      request: true,
      objection: true,
    });
  });

  it("ends on a consent withdrawn alone, and weighs no objection", () => {
    expect(fadp.ends(category("agreed"))).toBe("it is on consent, which a withdrawal ends");
    for (const { name } of built.all) {
      if (name !== "agreed") expect(fadp.ends(category(name)), name).toBeNull();
      expect(fadp.objectable(category(name)), name).toBe(false);
      expect(fadp.pendsObjection(category(name)), name).toBe(false);
    }
  });

  it("says its basis to a recipient, none for a category the app no longer has", () => {
    expect(fadp.recipientCategory(category("contracted"))).toEqual({ basis: "contract" });
    expect(fadp.recipientCategory(undefined)).toEqual({ basis: null });
  });
});

describe("the rights under the FADP", () => {
  const rightsOver = (decisions: readonly string[], names = built.all.map(({ name }) => name)) =>
    fadp.export({
      categories: {
        all: names.map(category),
        declared: names.filter((name) => name !== "default").map(category),
      },
      decisions: built.decisions.filter(({ name }) => decisions.includes(name)),
    }).rights;

  it("reach each what the law gives them over", () => {
    expect(rightsOver(["scoring", "contract", "consented"])).toEqual([
      { right: "access", article: "25", categories: null },
      {
        right: "portability",
        article: "28",
        categories: [
          "default",
          "contracted",
          "agreed",
          "silent",
          "disputed",
          "epidemic",
          "archive",
        ],
      },
      { right: "rectification", article: "32(1)", categories: null },
      { right: "note-of-dispute", article: "32(3)", categories: null },
      {
        right: "erasure",
        article: "32(2)(c)",
        categories: ["default", "contracted", "agreed", "weighed", "silent"],
      },
      { right: "prohibition-of-processing", article: "32(2)(a)", categories: null },
      { right: "prohibition-of-disclosure", article: "32(2)(b)", categories: null },
      { right: "human-intervention", article: "21(2)", categories: ["contracted", "obliged"] },
      { right: "complaint", article: "49", categories: null },
    ]);
  });

  it("leave out a review of a decision the person consented to, and portability of nothing", () => {
    const rights = rightsOver(["consented"], ["obliged"]).map(({ right }) => right);
    expect(rights).not.toContain("human-intervention");
    expect(rights).not.toContain("portability");
  });
});

describe("a declaration under the FADP", () => {
  it("takes each basis and none, and no other word", () => {
    for (const basis of FADP_BASES) expect(refusal({ basis }), basis).toBeNull();
    expect(refusal({})).toBeNull();
    expect(refusal({ basis: "public-task" })).toBe(
      'bounda.personal-data.ts: category "used" must name as its basis one of "consent", "legal-obligation", "vital-interests", "legitimate-interests", "contract", or leave it out',
    );
  });

  it("refuses what the GDPR asks of special and criminal data", () => {
    expect(refusal({ holds: ["health"], special: { condition: "public-health" } })).toBe(
      'bounda.personal-data.ts: category "used" gives its special, which no law the app is under has: leave special out',
    );
    expect(refusal({ criminal: { authority: "law" } })).toBe(
      'bounda.personal-data.ts: category "used" gives its criminal, which no law the app is under has: leave criminal out',
    );
  });

  it("refuses an exemption it has not, on consent, or for research without the purpose", () => {
    expect(refusal({ erasureExemption: "public-task" })).toBe(
      'bounda.personal-data.ts: category "used" must name as its erasureExemption one of "legal-claims", "public-interest", "archiving-research-or-statistics"',
    );
    expect(refusal({ basis: "consent", erasureExemption: "legal-claims" })).toBe(
      'bounda.personal-data.ts: category "used" is on consent, which a withdrawal leaves without a basis to keep it on, and cannot claim an erasureExemption',
    );
    expect(refusal({ erasureExemption: "archiving-research-or-statistics" })).toBe(
      'bounda.personal-data.ts: category "used" claims archiving-research-or-statistics (article 31(2)(e)), which needs one of "archiving-in-the-public-interest", "scientific-or-historical-research", "statistics" in processedFor',
    );
  });

  it("asks a decision for no ground, and refuses one the law has not", () => {
    const decision = { ...decided, categories: ["used"] };
    expect(refusal({}, decision)).toBeNull();
    expect(built.decisions.map((each) => fadp.decision(each))).toEqual([
      { ground: null },
      { ground: "contract" },
      { ground: "explicit-consent" },
    ]);
    expect(refusal({}, { ...decision, ground: "law" })).toBe(
      'bounda.personal-data.ts: automated decision "scoring" must name as its ground one of "contract", "explicit-consent", or leave it out',
    );
  });
});

describe("an exemption one law alone has the word for", () => {
  const under = (laws: readonly string[], category: object): string | null => {
    try {
      build({ used: { ...said, basis: "contract", ...category } }, {}, [...laws]);
    } catch (error) {
      return (error as Error).message;
    }
    return null;
  };
  const AT = 'bounda.personal-data.ts: category "used"';
  const special = { holds: ["beliefs"], special: { condition: "legal-claims" } };
  const claimed = { erasureExemption: { fadp: "legal-claims" } };
  const TWO = ["gdpr", "fadp"];
  const THREE = ["gdpr", "uk-gdpr", "fadp"];
  const unkept = (laws: string, does: string) =>
    `${AT} claims an erasureExemption under fadp, while ${laws} ${does} not keep it, so a forgetting erases it: declare what keeps it under ${laws}, or leave erasureExemption out`;

  it("leaves out the laws that keep the category themselves", () => {
    expect(under(TWO, { ...special, ...claimed })).toBeNull();
    expect(under(THREE, { ...special, ...claimed })).toBeNull();
    expect(under(TWO, { ...claimed, basis: { gdpr: "legal-obligation" } })).toBeNull();
  });

  it("names the laws that do not", () => {
    expect(under(TWO, claimed)).toBe(unkept("gdpr", "does"));
    expect(under(THREE, claimed)).toBe(unkept("gdpr and uk-gdpr", "do"));
    expect(
      under(THREE, {
        ...claimed,
        holds: ["criminal-records"],
        criminal: { gdpr: { authority: "law" }, "uk-gdpr": { authority: "legal-claims" } },
      }),
    ).toBe(unkept("gdpr", "does"));
  });

  it("reaches whatever another law keeps the category by", () => {
    const interest = { erasureExemption: { fadp: "public-interest" } };
    const onTask = { ...interest, basis: { gdpr: "public-task" } };
    expect(
      under(TWO, {
        ...onTask,
        holds: ["health"],
        special: { gdpr: { condition: "substantial-public-interest" } },
      }),
    ).toBeNull();
    expect(
      under(TWO, {
        ...interest,
        holds: ["health"],
        special: { gdpr: { condition: "public-health" } },
      }),
    ).toBeNull();
    const care = {
      holds: ["health"],
      special: { gdpr: { condition: "health-or-social-care" } },
    };
    expect(
      under(TWO, {
        ...care,
        erasureExemption: { gdpr: "public-health", fadp: "public-interest" },
      }),
    ).toBeNull();
    expect(under(TWO, { ...care, ...interest })).toBe(unkept("gdpr", "does"));
    expect(
      under(THREE, { ...interest, basis: { gdpr: "public-task", "uk-gdpr": "public-task" } }),
    ).toBeNull();
    expect(
      under(THREE, { ...interest, basis: { gdpr: "public-task", "uk-gdpr": "contract" } }),
    ).toBe(unkept("uk-gdpr", "does"));
  });

  it("is asked of each law that has it", () => {
    const archive = "archiving-research-or-statistics";
    expect(
      under(TWO, {
        ...special,
        processedFor: ["statistics"],
        erasureExemption: { fadp: archive },
      }),
    ).toBe(`${AT} gives its erasureExemption under fadp and leaves gdpr unanswered: add gdpr`);
    expect(under(TWO, { ...special, erasureExemption: { fadp: "whim" } })).toBe(
      `${AT} gives its erasureExemption under fadp and leaves gdpr unanswered: add gdpr`,
    );
    expect(under(TWO, { ...special, erasureExemption: "legal-claims" })).toBe(
      `${AT} gives its erasureExemption "legal-claims" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, fadp: … }, where a law without the word may be left out`,
    );
  });
});
