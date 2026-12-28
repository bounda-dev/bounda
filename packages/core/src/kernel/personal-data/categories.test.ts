import { describe, expect, it } from "vitest";
import { ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { PERSONAL_DATA_KINDS, SPECIAL_CATEGORY_KINDS } from "../../modules/personal-data-kind.ts";
import type { Registry } from "../../modules/registry.ts";
import { createTestApp } from "../../testing/index.ts";
import { gdpr, gdprReading } from "../laws/gdpr.ts";
import type { Law } from "../laws/law.ts";
import { keepsNothing, lawSaying, under, underAsWritten } from "../test-support.ts";
import {
  buildPersonalCategories,
  checkAppliedCategories,
  checkCategory,
  checkCategoryNames,
  checkMarkedCategories,
  checkRecordedCategories,
  formatRetention,
  isDefaultCategory,
  type PersonalCategory,
} from "./categories.ts";

const FORGOTTEN = { request: false, objection: false, tenant: false };
const KEPT = { request: true, objection: true, tenant: true };

// What the GDPR reads of a category, by its name: nothing of one that declares none.
const read = (values: object = {}) => ({
  gdpr: { basis: null, special: null, criminal: null, erasureExemption: null, ...values },
});

// Without decisions given, a module that declares none.
const module = (categories: unknown, ...decisions: unknown[]): PersonalDataModule =>
  ({
    laws: ["gdpr"],
    categories,
    automatedDecisions: decisions.length === 0 ? {} : decisions[0],
  }) as PersonalDataModule;

const refusal = (categories: unknown, ...decisions: unknown[]): string => {
  try {
    buildPersonalCategories({ module: module(categories, ...decisions), retention: null });
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigurationError);
    return (error as Error).message;
  }
  throw new Error("expected a refusal");
};

describe("buildPersonalCategories", () => {
  it("puts the default category first, with the app's retention and no basis, then the declared ones in order", () => {
    const categories = buildPersonalCategories({
      module: {
        laws: ["gdpr"],
        automatedDecisions: {},
        categories: {
          profile: {
            basis: "contract",
            retention: "30d",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
          invoices: {
            basis: "legal-obligation",
            retention: "6y",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        },
      },
      retention: { months: 0, ms: 5_000 },
    });
    const said = {
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
      processedFor: [],
      objectable: false,
      pendsObjection: false,
    };
    expect(categories.all).toEqual([
      {
        name: "default",
        retention: { months: 0, ms: 5_000 },
        purposes: [],
        holds: null,
        sources: [],
        processedFor: [],
        under: read(),
        retired: false,
        claiming: [],
        survives: FORGOTTEN,
        objectable: false,
        pendsObjection: true,
      },
      {
        name: "profile",
        retention: { months: 0, ms: 2_592_000_000 },
        ...said,
        under: read({ basis: "contract" }),
        retired: false,
        claiming: [],
        survives: FORGOTTEN,
      },
      {
        name: "invoices",
        retention: { months: 72, ms: 0 },
        ...said,
        under: read({ basis: "legal-obligation" }),
        retired: false,
        claiming: [],
        survives: KEPT,
      },
    ]);
    expect(categories.decisions).toEqual([]);
    expect(categories.declared.map(({ name }) => name)).toEqual(["profile", "invoices"]);
    expect(categories.of("default")?.retention).toEqual({ months: 0, ms: 5_000 });
    expect(categories.of("nope")).toBeUndefined();
  });

  it("has the default category alone without bounda.personal-data.ts", () => {
    const categories = buildPersonalCategories({ module: undefined, retention: null });
    expect(categories.all).toEqual([
      {
        name: "default",
        retention: null,
        purposes: [],
        holds: null,
        sources: [],
        processedFor: [],
        under: read(),
        retired: false,
        claiming: [],
        survives: FORGOTTEN,
        objectable: false,
        pendsObjection: true,
      },
    ]);
    expect(categories.declared).toEqual([]);
    expect(categories.decisions).toEqual([]);
  });

  it("keeps the purposes, the sources and the automated decisions it declares, and refuses those it cannot read", () => {
    const profile = {
      basis: "contract",
      retention: "1d",
      purposes: ["Greet them", "Bill them"],
      holds: ["identifiers"],
      sources: [
        "data-subject",
        "derived",
        { kind: "third-party", name: "A broker" },
        { kind: "public", name: "The register" },
      ],
    };
    const scoring = {
      categories: ["profile", "default"],
      logic: "A score of their answers",
      significance: "Whether they may pay later",
      consequences: "Paying upfront",
      profiling: true,
      ground: "explicit-consent",
    };
    const built = buildPersonalCategories({
      module: module({ profile }, { scoring }),
      retention: null,
    });
    expect(built.of("profile")).toMatchObject({
      purposes: profile.purposes,
      sources: profile.sources,
    });
    const { ground, ...decided } = scoring;
    expect(built.decisions).toEqual([{ name: "scoring", ...decided, under: { gdpr: ground } }]);
    const at = 'bounda.personal-data.ts: category "profile"';
    const purposes = `${at} must name its purposes, at least one, each in words for the person`;
    for (const wrong of [undefined, [], [" "], [1], ["Greet them", " "], "Greet them"]) {
      expect(refusal({ profile: { ...profile, purposes: wrong } })).toBe(purposes);
    }
    const sources = `${at} must name its sources, at least one: "data-subject", "derived", or { kind: "third-party" or "public", name }`;
    for (const wrong of [
      undefined,
      [],
      ["rumour"],
      [null],
      [{ kind: "third-party" }],
      [{ kind: "public", name: " " }],
      [{ kind: "broker", name: "A broker" }],
      "data-subject",
    ]) {
      expect(refusal({ profile: { ...profile, sources: wrong } })).toBe(sources);
    }
    for (const wrong of [undefined, null, [], "none"]) {
      expect(refusal({ profile }, wrong)).toBe(
        "bounda.personal-data.ts must export automatedDecisions as an object, {} when the app decides nothing about a person by automated means alone",
      );
    }
    const decision = 'bounda.personal-data.ts: automated decision "scoring"';
    for (const wrong of [undefined, [], ["credit"], [1], "profile"]) {
      expect(refusal({ profile }, { scoring: { ...scoring, categories: wrong } })).toBe(
        `${decision} must name the categories it decides on, at least one, each declared or "default"`,
      );
    }
    expect(refusal({ profile }, { scoring: null })).toContain("must name the categories");
    for (const field of ["logic", "significance", "consequences"]) {
      for (const wrong of [undefined, "", "  ", 3]) {
        expect(refusal({ profile }, { scoring: { ...scoring, [field]: wrong } })).toBe(
          `${decision} must give its ${field} in words for the person`,
        );
      }
    }
    for (const wrong of [undefined, "yes", 1]) {
      expect(refusal({ profile }, { scoring: { ...scoring, profiling: wrong } })).toBe(
        `${decision} must say whether it profiles the person`,
      );
    }
    expect(
      buildPersonalCategories({
        module: module({ profile }, { scoring: { ...scoring, profiling: false } }),
        retention: null,
      }).decisions[0]?.profiling,
    ).toBe(false);
    for (const wrong of [undefined, "whim", "consent"]) {
      expect(refusal({ profile }, { scoring: { ...scoring, ground: wrong } })).toBe(
        `${decision} must name its ground, one of "contract", "law", "explicit-consent"`,
      );
    }
  });

  it("keeps what each category holds, each kind once, in its order, and refuses what it cannot read", () => {
    const said = {
      basis: "contract",
      retention: "1d",
      purposes: ["Serve the person"],
      sources: ["data-subject"],
    };
    const built = buildPersonalCategories({
      module: module({
        contact: { ...said, holds: ["location", "identifiers", "location"] },
        plain: { ...said, holds: [] },
        gone: { ...said, holds: ["purchases"], retired: true },
        all: {
          ...said,
          holds: [...PERSONAL_DATA_KINDS],
          special: { condition: "legal-claims" },
          criminal: { authority: "law" },
        },
      }),
      retention: null,
    });
    expect(built.all.map(({ name, holds }) => [name, holds])).toEqual([
      ["default", null],
      ["contact", ["location", "identifiers"]],
      ["plain", []],
      ["gone", ["purchases"]],
      ["all", PERSONAL_DATA_KINDS],
    ]);
    const at = 'bounda.personal-data.ts: category "contact"';
    const known = PERSONAL_DATA_KINDS.map((kind) => `"${kind}"`).join(", ");
    for (const wrong of [undefined, null, "identifiers", { identifiers: true }]) {
      expect(refusal({ contact: { ...said, holds: wrong } })).toBe(
        `${at} must say in holds which kinds of personal data it contains, [] for none of ${known}`,
      );
    }
    for (const [wrong, named] of [
      ["helth", '"helth"'],
      [1, "1"],
      [null, "null"],
    ]) {
      expect(refusal({ contact: { ...said, holds: ["identifiers", wrong] } })).toBe(
        `${at} names ${named} in holds, a kind of data Bounda does not know; it knows ${known}`,
      );
    }
  });

  it("keeps the condition and the authority of a category that holds special categories of data or criminal data, and refuses one without them, or with them and no such data", () => {
    const said = {
      retention: "1d",
      purposes: ["Treat them"],
      sources: ["data-subject"],
    };
    const built = buildPersonalCategories({
      module: module({
        care: {
          basis: "contract",
          ...said,
          holds: ["health", "identifiers", "genetic"],
          special: { condition: "health-or-social-care" },
        },
        record: {
          basis: "legal-obligation",
          ...said,
          holds: ["criminal-records"],
          criminal: { authority: "law" },
        },
        both: {
          basis: "public-task",
          ...said,
          holds: ["sexuality", "criminal-records"],
          special: { condition: "legal-claims" },
          criminal: { authority: "official-authority" },
        },
        kept: {
          basis: "legal-obligation",
          ...said,
          holds: ["union-membership"],
          special: { condition: "employment-and-social-protection" },
        },
      }),
      retention: null,
    });
    expect(built.of("care")).toMatchObject({
      holds: ["health", "identifiers", "genetic"],
      under: { gdpr: { special: { condition: "health-or-social-care" }, criminal: null } },
    });
    expect(built.of("record")).toMatchObject({
      under: { gdpr: { special: null, criminal: { authority: "law" } } },
    });
    expect(built.of("both")).toMatchObject({
      under: {
        gdpr: {
          special: { condition: "legal-claims" },
          criminal: { authority: "official-authority" },
        },
      },
    });
    expect(built.of("kept")).toMatchObject({
      under: { gdpr: { special: { condition: "employment-and-social-protection" } } },
    });
    const at = 'bounda.personal-data.ts: category "care"';
    const conditions =
      '"explicit-consent", "employment-and-social-protection", "vital-interests", "not-for-profit-body", "made-public", "legal-claims", "substantial-public-interest", "health-or-social-care", "public-health", "archiving-research-or-statistics"';
    for (const kind of [
      "ethnicity",
      "beliefs",
      "political-views",
      "union-membership",
      "health",
      "health-ids",
      "genetic",
      "biometric",
      "sexuality",
    ]) {
      const special = `${at} holds "${kind}", special categories of data (article 9), and must name in special: { condition } the condition of article 9(2) it processes them on, one of ${conditions}`;
      const holds = ["identifiers", kind];
      for (const wrong of [undefined, null, "health", {}, { condition: "whim" }]) {
        expect(refusal({ care: { basis: "contract", ...said, holds, special: wrong } })).toBe(
          special,
        );
      }
    }
    const criminal = `${at} holds "criminal-records" and must name in criminal: { authority } the authority of article 10 it processes them under, one of "official-authority", "law"`;
    for (const wrong of [undefined, null, "law", {}, { authority: "court" }]) {
      expect(
        refusal({
          care: { basis: "contract", ...said, holds: ["criminal-records"], criminal: wrong },
        }),
      ).toBe(criminal);
    }
    const holds = ["biometric-not-identifying", "administrative-sanctions", "social-assistance"];
    for (const groundless of [{ condition: "explicit-consent" }, null, {}]) {
      expect(refusal({ care: { basis: "contract", ...said, holds, special: groundless } })).toBe(
        `${at} gives special, while its holds names no special category of data (article 9): leave special out, or add to holds what it contains, at least one of "ethnicity", "beliefs", "political-views", "union-membership", "health", "health-ids", "genetic", "biometric", "sexuality"`,
      );
    }
    for (const groundless of [{ authority: "law" }, null]) {
      expect(refusal({ care: { basis: "contract", ...said, holds, criminal: groundless } })).toBe(
        `${at} gives criminal, while its holds names no "criminal-records" (article 10): leave criminal out, or add them to holds`,
      );
    }
    const consented = { ...said, holds: ["health"], special: { condition: "explicit-consent" } };
    expect(refusal({ care: { basis: "legal-obligation", ...consented } })).toBe(
      `${at} is kept past a forgetting (legal-obligation), and cannot rest its special categories of data on explicit-consent, which a withdrawal ends`,
    );
    expect(
      buildPersonalCategories({
        module: module({ care: { basis: "consent", ...consented } }),
        retention: null,
      }).of("care")?.under,
    ).toEqual(read({ basis: "consent", special: { condition: "explicit-consent" } }));
  });

  it("keeps the purposes the GDPR has rules for, and refuses those it cannot read and special data on archiving-research-or-statistics without one of article 89(1)", () => {
    const said = {
      retention: "1d",
      purposes: ["Write to them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    const built = buildPersonalCategories({
      module: module({
        news: { basis: "consent", ...said, processedFor: ["direct-marketing"] },
        study: {
          basis: "legitimate-interests",
          ...said,
          processedFor: ["statistics", "scientific-or-historical-research"],
          holds: ["health"],
          special: { condition: "archiving-research-or-statistics" },
        },
        archive: {
          basis: "public-task",
          ...said,
          processedFor: ["archiving-in-the-public-interest"],
          holds: ["political-views"],
          special: { condition: "archiving-research-or-statistics" },
        },
        plain: { basis: "contract", ...said },
      }),
      retention: null,
    });
    expect(built.of("news")?.processedFor).toEqual(["direct-marketing"]);
    expect(built.of("study")?.processedFor).toEqual([
      "statistics",
      "scientific-or-historical-research",
    ]);
    expect(built.of("archive")?.processedFor).toEqual(["archiving-in-the-public-interest"]);
    expect(built.of("plain")?.processedFor).toEqual([]);
    const at = 'bounda.personal-data.ts: category "news"';
    for (const wrong of [null, [], ["whim"], "direct-marketing", ["direct-marketing", 1]]) {
      expect(refusal({ news: { basis: "consent", ...said, processedFor: wrong } })).toBe(
        `${at} must name in processedFor at least one of "direct-marketing", "archiving-in-the-public-interest", "scientific-or-historical-research", "statistics", "inferring-characteristics"`,
      );
    }
    const archival = `${at} holds special categories of data on archiving-research-or-statistics and must name the purpose of article 89(1) it serves in processedFor, one of "archiving-in-the-public-interest", "scientific-or-historical-research", "statistics"`;
    const special = {
      holds: ["health"],
      special: { condition: "archiving-research-or-statistics" },
    };
    expect(refusal({ news: { basis: "contract", ...said, ...special } })).toBe(archival);
    expect(
      refusal({
        news: { basis: "contract", ...said, ...special, processedFor: ["direct-marketing"] },
      }),
    ).toBe(archival);
  });

  it("names the exemptions of article 17(3) a category's basis, condition and claim carry, none on consent, and refuses a claim that does not apply", () => {
    const said = {
      retention: "1d",
      purposes: ["Treat them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    const on = (condition: string) => ({ holds: ["health"], special: { condition } });
    const built = buildPersonalCategories({
      module: module({
        served: { basis: "contract", ...said },
        taxed: { basis: "legal-obligation", ...said },
        public: { basis: "public-task", ...said },
        treated: { basis: "contract", ...said, ...on("health-or-social-care") },
        screened: {
          basis: "contract",
          ...said,
          ...on("health-or-social-care"),
          erasureExemption: "public-health",
        },
        tracked: { basis: "vital-interests", ...said, ...on("public-health") },
        claimed: {
          basis: "vital-interests",
          ...said,
          ...on("public-health"),
          erasureExemption: "public-health",
        },
        disputed: { basis: "contract", ...said, ...on("legal-claims") },
        consented: { basis: "consent", ...said, ...on("public-health") },
        defended: { basis: "consent", ...said, ...on("legal-claims") },
        counted: {
          basis: "legitimate-interests",
          ...said,
          processedFor: ["statistics"],
          erasureExemption: "archiving-research-or-statistics",
        },
        uncounted: { basis: "legitimate-interests", ...said, processedFor: ["statistics"] },
        everything: {
          basis: "legal-obligation",
          ...said,
          ...on("public-health"),
          processedFor: ["archiving-in-the-public-interest"],
          erasureExemption: "archiving-research-or-statistics",
        },
        litigated: { basis: "public-task", ...said, ...on("legal-claims") },
      }),
      retention: null,
    });
    const exemptions = Object.fromEntries(
      built.declared.map((category) => [
        category.name,
        gdpr.category(category).erasureExemptions.map(({ exemption }) => exemption),
      ]),
    );
    expect(exemptions).toEqual({
      served: [],
      taxed: ["legal-obligation"],
      public: ["public-task"],
      treated: [],
      screened: ["public-health"],
      tracked: ["public-health"],
      claimed: ["public-health"],
      disputed: ["legal-claims"],
      consented: [],
      defended: [],
      counted: ["archiving-research-or-statistics"],
      uncounted: [],
      everything: ["legal-obligation", "public-health", "archiving-research-or-statistics"],
      litigated: ["public-task", "legal-claims"],
    });
    const at = 'bounda.personal-data.ts: category "care"';
    for (const wrong of [null, "whim", "legal-obligation", "public-task", "legal-claims"]) {
      expect(refusal({ care: { basis: "contract", ...said, erasureExemption: wrong } })).toBe(
        `${at} must name as its erasureExemption one of "public-health", "archiving-research-or-statistics"`,
      );
    }
    for (const claim of ["public-health", "archiving-research-or-statistics"]) {
      expect(
        refusal({
          care: {
            basis: "consent",
            ...said,
            ...on("public-health"),
            processedFor: ["statistics"],
            erasureExemption: claim,
          },
        }),
      ).toBe(
        `${at} is on consent, which a withdrawal leaves without a basis to keep it on, and cannot claim an erasureExemption`,
      );
    }
    const health = `${at} claims public-health (article 17(3)(c)), which needs special categories of data on health-or-social-care or public-health`;
    expect(
      refusal({ care: { basis: "contract", ...said, erasureExemption: "public-health" } }),
    ).toBe(health);
    expect(
      refusal({
        care: {
          basis: "contract",
          ...said,
          ...on("vital-interests"),
          erasureExemption: "public-health",
        },
      }),
    ).toBe(health);
    const research = `${at} claims archiving-research-or-statistics (article 17(3)(d)), which needs one of "archiving-in-the-public-interest", "scientific-or-historical-research", "statistics" in processedFor`;
    for (const processedFor of [undefined, ["direct-marketing"]]) {
      expect(
        refusal({
          care: {
            basis: "contract",
            ...said,
            ...(processedFor === undefined ? {} : { processedFor }),
            erasureExemption: "archiving-research-or-statistics",
          },
        }),
      ).toBe(research);
    }
  });

  it("refuses a category kept past a forgetting whose special data rests on explicit consent, or that is processed for direct marketing", () => {
    const said = {
      retention: "1d",
      purposes: ["Write to them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    const at = 'bounda.personal-data.ts: category "news"';
    const consented = { holds: ["health"], special: { condition: "explicit-consent" } };
    expect(refusal({ news: { basis: "public-task", ...said, ...consented } })).toBe(
      `${at} is kept past a forgetting (public-task), and cannot rest its special categories of data on explicit-consent, which a withdrawal ends`,
    );
    expect(
      refusal({
        news: {
          basis: "contract",
          ...said,
          ...consented,
          processedFor: ["scientific-or-historical-research"],
          erasureExemption: "archiving-research-or-statistics",
        },
      }),
    ).toBe(
      `${at} is kept past a forgetting (archiving-research-or-statistics), and cannot rest its special categories of data on explicit-consent, which a withdrawal ends`,
    );
    expect(
      refusal({
        news: {
          basis: "legal-obligation",
          ...said,
          ...consented,
          processedFor: ["statistics"],
          erasureExemption: "archiving-research-or-statistics",
        },
      }),
    ).toBe(
      `${at} is kept past a forgetting (legal-obligation, archiving-research-or-statistics), and cannot rest its special categories of data on explicit-consent, which a withdrawal ends`,
    );
    const marketing = (exemptions: string) =>
      `${at} is kept past a forgetting (${exemptions}), and cannot be processed for direct-marketing, which an objection stops at once (article 21(3))`;
    expect(
      refusal({ news: { basis: "legal-obligation", ...said, processedFor: ["direct-marketing"] } }),
    ).toBe(marketing("legal-obligation"));
    expect(
      refusal({
        news: {
          basis: "contract",
          ...said,
          holds: ["health"],
          special: { condition: "legal-claims" },
          processedFor: ["statistics", "direct-marketing"],
          erasureExemption: "archiving-research-or-statistics",
        },
      }),
    ).toBe(marketing("archiving-research-or-statistics, legal-claims"));
    const allowed = buildPersonalCategories({
      module: module({
        news: { basis: "legitimate-interests", ...said, processedFor: ["direct-marketing"] },
        offers: {
          basis: "consent",
          ...said,
          holds: ["health"],
          special: { condition: "public-health" },
          processedFor: ["direct-marketing"],
        },
        consented: { basis: "contract", ...said, ...consented },
      }),
      retention: null,
    });
    expect(allowed.declared.map(({ name }) => name)).toEqual(["news", "offers", "consented"]);
  });

  it("lets an automated decision on special categories of data rest only on explicit consent or a substantial public interest, with its measures, as article 22(4) asks", () => {
    const said = {
      retention: "1d",
      purposes: ["Treat them"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    const categories = {
      profile: { basis: "contract", ...said },
      consented: {
        basis: "contract",
        ...said,
        holds: ["health"],
        special: { condition: "explicit-consent" },
      },
      public: {
        basis: "public-task",
        ...said,
        holds: ["biometric"],
        special: { condition: "substantial-public-interest" },
      },
      care: {
        basis: "contract",
        ...said,
        holds: ["health"],
        special: { condition: "health-or-social-care" },
      },
      record: {
        basis: "legal-obligation",
        ...said,
        holds: ["criminal-records"],
        criminal: { authority: "law" },
      },
    };
    const decision = {
      logic: "A score of their answers",
      significance: "Whether they are covered",
      consequences: "A human decides instead",
      profiling: true,
      ground: "explicit-consent",
    };
    const measures = "A clinician reviews every refusal";
    const built = buildPersonalCategories({
      module: module(categories, {
        cover: { ...decision, categories: ["consented", "public", "profile"], measures },
        vet: { ...decision, categories: ["record", "profile"] },
        greet: { ...decision, categories: ["profile"], measures },
      }),
      retention: null,
    });
    const { ground, ...decided } = decision;
    const under = { gdpr: ground };
    expect(built.decisions).toEqual([
      {
        name: "cover",
        ...decided,
        categories: ["consented", "public", "profile"],
        measures,
        under,
      },
      { name: "vet", ...decided, categories: ["record", "profile"], under },
      { name: "greet", ...decided, categories: ["profile"], measures, under },
    ]);
    expect(built.decisions[1]).not.toHaveProperty("measures");
    const at = 'bounda.personal-data.ts: automated decision "cover"';
    expect(
      refusal(categories, { cover: { ...decision, categories: ["consented", "care"], measures } }),
    ).toBe(
      `${at} decides on special categories of data of "care", processed on "health-or-social-care"; article 22(4) allows it only on "explicit-consent", "substantial-public-interest"`,
    );
    for (const decided of [["consented"], ["profile", "public"]]) {
      expect(refusal(categories, { cover: { ...decision, categories: decided } })).toBe(
        `${at} decides on special categories of data and must give the measures that safeguard the person, in words for them (article 22(4))`,
      );
    }
    for (const wrong of ["", "  ", 3, null]) {
      expect(
        refusal(categories, { cover: { ...decision, categories: ["profile"], measures: wrong } }),
      ).toBe(`${at} must give its measures in words for the person`);
    }
  });

  it("refuses what the types would have refused, naming the category and the rule", () => {
    expect(refusal(null)).toBe("bounda.personal-data.ts must export categories as an object");
    expect(refusal(["profile"])).toBe(
      "bounda.personal-data.ts must export categories as an object",
    );
    expect(refusal("profile")).toBe("bounda.personal-data.ts must export categories as an object");
    expect(
      refusal({
        default: {
          basis: "consent",
          retention: "1d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      }),
    ).toBe(
      'bounda.personal-data.ts: category "default" is the category of fields marked without one, and cannot be declared',
    );
    for (const name of ["1st", "with space", "-dash", ""]) {
      expect(
        refusal({
          [name]: {
            basis: "consent",
            retention: "1d",
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        }),
      ).toBe(
        `bounda.personal-data.ts: category "${name}" must start with a letter and hold only letters, digits, "-" and "_"`,
      );
    }
    expect(
      refusal({
        a_b: {
          basis: "whim",
          retention: "1d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      }),
    ).toBe(
      'bounda.personal-data.ts: category "a_b" must name its basis, one of "consent", "contract", "legal-obligation", "vital-interests", "public-task", "legitimate-interests"',
    );
    expect(refusal({ "a-1": null })).toContain("must give its retention");
    expect(
      refusal({
        profile: {
          retention: "1d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      }),
    ).toBe(
      'bounda.personal-data.ts: category "profile" must name its basis, one of "consent", "contract", "legal-obligation", "vital-interests", "public-task", "legitimate-interests"',
    );
    expect(
      refusal({
        profile: {
          basis: "consent",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      }),
    ).toBe(
      'bounda.personal-data.ts: category "profile" must give its retention as a duration, such as "30d", milliseconds, or whole months or years, such as "6y"',
    );
    expect(
      refusal({
        profile: {
          basis: "consent",
          retention: "a month",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      }),
    ).toBe(
      'bounda.personal-data.ts: category "profile" must give its retention as a duration, such as "30d", milliseconds, or whole months or years, such as "6y"',
    );
    expect(
      refusal({
        profile: {
          basis: "consent",
          retention: 0,
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      }),
    ).toBe('bounda.personal-data.ts: category "profile" must keep its data for more than no time');
    expect(
      buildPersonalCategories({
        module: module({
          p: {
            basis: "consent",
            retention: 1,
            purposes: ["Serve the person"],
            holds: ["identifiers"],
            sources: ["data-subject"],
          },
        }),
        retention: null,
      }).of("p")?.retention,
    ).toEqual({ months: 0, ms: 1 });
  });
});

describe("a declaration under two laws", () => {
  const said = {
    retention: "30d",
    purposes: ["Serve them"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  const scoring = {
    categories: ["news"],
    logic: "A score from past orders",
    significance: "Whether credit is given",
    consequences: "Credit, or none",
    profiling: true,
  };
  const built = (categories: unknown, decisions: unknown = {}, laws = [gdpr, keepsNothing]) =>
    buildPersonalCategories({
      module: under({ categories, automatedDecisions: decisions } as never, laws),
      retention: null,
    });
  const refusal = (categories: unknown, decisions: unknown = {}, laws = [gdpr, keepsNothing]) => {
    try {
      built(categories, decisions, laws);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      return (error as Error).message;
    }
    return null;
  };
  const at = 'bounda.personal-data.ts: category "orders"';

  it("keeps what each law reads of a category and of a decision, under the law's name", () => {
    const {
      of,
      decisions,
      default: fallback,
    } = built(
      {
        orders: {
          ...said,
          basis: { gdpr: "legal-obligation", otherwise: "contract" },
          holds: ["health"],
          special: {
            gdpr: { condition: "legal-claims" },
            "keeps-nothing": { condition: "made-public" },
          },
          erasureExemption: undefined,
        },
        news: { ...said, basis: "consent" },
      },
      { scoring: { ...scoring, ground: { "keeps-nothing": "law", gdpr: "contract" } } },
    );
    expect(of("orders")?.under).toEqual({
      gdpr: { ...read().gdpr, basis: "legal-obligation", special: { condition: "legal-claims" } },
      "keeps-nothing": { ...read().gdpr, basis: "contract", special: { condition: "made-public" } },
    });
    expect(of("news")?.under).toEqual({
      gdpr: { ...read().gdpr, basis: "consent" },
      "keeps-nothing": { ...read().gdpr, basis: "consent" },
    });
    expect(fallback.under).toEqual({ gdpr: read().gdpr, "keeps-nothing": read().gdpr });
    expect(decisions).toEqual([
      { name: "scoring", ...scoring, under: { gdpr: "contract", "keeps-nothing": "law" } },
    ]);
    expect(of("orders")?.survives).toEqual({ request: true, objection: true, tenant: true });
  });

  it("tells each law's own refusal under its name, and a decision's as a category's", () => {
    expect(
      refusal({ orders: { ...said, basis: { gdpr: "contract", "keeps-nothing": "whim" } } }),
    ).toBe(
      `${at}, under keeps-nothing, must name its basis, one of "consent", "contract", "legal-obligation", "vital-interests", "public-task", "legitimate-interests"`,
    );
    expect(refusal({ orders: { ...said, basis: "whim" } })).toBe(
      `${at}, under gdpr, must name its basis, one of "consent", "contract", "legal-obligation", "vital-interests", "public-task", "legitimate-interests"`,
    );
    expect(
      refusal(
        { news: { ...said, basis: "contract" } },
        { scoring: { ...scoring, ground: { gdpr: "contract", otherwise: "whim" } } },
      ),
    ).toBe(
      'bounda.personal-data.ts: automated decision "scoring", under keeps-nothing, must name its ground, one of "contract", "law", "explicit-consent"',
    );
  });

  it("refuses a value per law that leaves a law unanswered, of a category and of a decision", () => {
    expect(refusal({ orders: { ...said, basis: { gdpr: "contract" } } })).toBe(
      `${at} gives its basis under gdpr and leaves keeps-nothing unanswered: add keeps-nothing, or otherwise for the laws not named`,
    );
    for (const field of ["special", "criminal", "erasureExemption"]) {
      expect(
        refusal({ orders: { ...said, basis: "contract", [field]: { gdpr: { given: true } } } }),
      ).toBe(
        `${at} gives its ${field} under gdpr and leaves keeps-nothing unanswered: add keeps-nothing${field === "special" ? ", or otherwise for the laws not named" : ""}`,
      );
    }
    expect(
      refusal(
        { news: { ...said, basis: "contract" } },
        { scoring: { ...scoring, ground: { gdpr: "contract" } } },
      ),
    ).toBe(
      'bounda.personal-data.ts: automated decision "scoring" gives its ground under gdpr and leaves keeps-nothing unanswered: add keeps-nothing, or otherwise for the laws not named',
    );
  });

  it("refuses what rests on a rule of one law given alone, of a category and of a decision", () => {
    const asWritten =
      (categories: object, automatedDecisions: object = {}) =>
      () =>
        buildPersonalCategories({
          module: underAsWritten({ categories, automatedDecisions } as never, [gdpr, keepsNothing]),
          retention: null,
        });
    const rule =
      'which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, "keeps-nothing": … }';
    expect(asWritten({ orders: { ...said, basis: "legal-obligation" } })).toThrow(
      new ConfigurationError(`${at} gives its basis "legal-obligation" alone, ${rule}`),
    );
    expect(
      asWritten(
        { news: { ...said, basis: "contract" } },
        { scoring: { ...scoring, ground: { gdpr: "contract", otherwise: "law" } } },
      ),
    ).toThrow(
      new ConfigurationError(
        `bounda.personal-data.ts: automated decision "scoring" gives otherwise "law" for its ground, ${rule}`,
      ),
    );
  });

  it("refuses undefined under a law's name as leaving the law unanswered", () => {
    for (const field of ["special", "criminal", "erasureExemption"]) {
      expect(
        refusal({ orders: { ...said, basis: "contract", [field]: { gdpr: undefined } } }),
      ).toBe(
        `${at} gives its ${field} under gdpr as undefined, which leaves gdpr unanswered: give gdpr a value`,
      );
    }
    expect(
      refusal({ orders: { ...said, basis: { gdpr: "contract", otherwise: undefined } } }),
    ).toBe(
      `${at} gives otherwise for its basis as undefined, which leaves keeps-nothing unanswered: give otherwise a value`,
    );
    expect(
      refusal(
        { news: { ...said, basis: "contract" } },
        { scoring: { ...scoring, ground: { gdpr: undefined, "keeps-nothing": "law" } } },
      ),
    ).toBe(
      'bounda.personal-data.ts: automated decision "scoring" gives its ground under gdpr as undefined, which leaves gdpr unanswered: give gdpr a value',
    );
  });

  it("refuses a category one law requires kept while another has it end, and no other", () => {
    const onConsent = lawSaying("on-consent", {});
    const laws = [gdpr, onConsent];
    expect(
      refusal(
        { orders: { ...said, basis: { gdpr: "legal-obligation", "on-consent": "consent" } } },
        {},
        laws,
      ),
    ).toBe(
      `${at} must be kept under gdpr, while under on-consent it is on consent, which a withdrawal ends: declare two categories`,
    );
    expect(
      refusal(
        { orders: { ...said, basis: { gdpr: "public-task", "on-consent": "consent" } } },
        {},
        laws,
      ),
    ).toBeNull();
    expect(
      refusal(
        { orders: { ...said, basis: { gdpr: "legal-obligation", "on-consent": "contract" } } },
        {},
        laws,
      ),
    ).toBeNull();
  });

  it("refuses a value per law under one law, of a category and of a decision, undefined too", () => {
    for (const field of ["basis", "special", "criminal", "erasureExemption"]) {
      for (const given of [{ gdpr: "contract" }, { gdpr: undefined }, { otherwise: "contract" }]) {
        expect(
          refusal({ orders: { ...said, basis: "contract", [field]: given } }, {}, [gdpr]),
        ).toBe(`${at} gives its ${field} per law, and the app is under one: give the value alone`);
      }
    }
    expect(
      refusal(
        { news: { ...said, basis: "contract" } },
        { scoring: { ...scoring, ground: { gdpr: "contract" } } },
        [gdpr],
      ),
    ).toBe(
      'bounda.personal-data.ts: automated decision "scoring" gives its ground per law, and the app is under one: give the value alone',
    );
  });

  it("names a category under one law without the law", () => {
    expect(refusal({ orders: { ...said, basis: "whim" } }, {}, [gdpr])).toBe(
      `${at} must name its basis, one of "consent", "contract", "legal-obligation", "vital-interests", "public-task", "legitimate-interests"`,
    );
    expect(
      built({ orders: { ...said, basis: "contract" } }, {}, [gdpr]).of("orders")?.under,
    ).toEqual(read({ basis: "contract" }));
  });
});

describe("a declaration under a law that lets a basis and a ground be left out", () => {
  // It keeps what it is given, and nothing for what it is not.
  const lax = lawSaying("lax", {
    optional: ["basis", "ground"],
    readCategory: ({ written: { basis } }) => ({
      special: null,
      criminal: null,
      erasureExemption: null,
      basis: (basis ?? null) as "contract" | null,
    }),
    readDecision: ({ ground }) => (ground ?? null) as never,
  });
  const said = {
    retention: "30d",
    purposes: ["Serve the person"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  const scoring = {
    categories: ["orders"],
    logic: "A score",
    significance: "Credit",
    consequences: "None",
    profiling: true,
  };
  const built = (laws: Parameters<typeof underAsWritten>[1], basis: object, ground: object) =>
    buildPersonalCategories({
      module: underAsWritten(
        {
          categories: { orders: { ...said, ...basis } },
          automatedDecisions: { scoring: { ...scoring, ...ground } },
        } as unknown as PersonalDataModule,
        laws,
      ),
      retention: null,
    });

  it("reads none under that law, alone or beside one that asks, of a category still a declared one", () => {
    const alone = built([lax], {}, {});
    const beside = built(
      [gdpr, lax],
      { basis: { gdpr: "legal-obligation" } },
      { ground: { gdpr: "law" } },
    );
    for (const categories of [alone, beside]) {
      const orders = categories.of("orders");
      expect(categories.declared).toEqual([orders]);
      expect(orders).toMatchObject({
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        under: { lax: { basis: null } },
      });
      expect(isDefaultCategory(orders as PersonalCategory)).toBe(false);
      expect(categories.decisions[0]?.under.lax).toBeNull();
      const [told] = lax
        .export({
          categories,
          decisions: categories.decisions,
        })
        .rights.filter(({ right }) => right === "erasure");
      expect(told?.categories).toContain("orders");
    }
    expect(beside.of("orders")?.under.gdpr).toMatchObject({ basis: "legal-obligation" });
    expect(beside.of("orders")?.survives).toEqual(KEPT);
  });

  it("still refuses one left out altogether where another law asks", () => {
    expect(() => built([gdpr, lax], {}, { ground: "contract" })).toThrow(
      'bounda.personal-data.ts: category "orders", under gdpr, must name its basis, one of ',
    );
    expect(() => built([gdpr, lax], { basis: "contract" }, {})).toThrow(
      'bounda.personal-data.ts: automated decision "scoring", under gdpr, must name its ground, one of ',
    );
    expect(() => built([gdpr, lax], { basis: "contract" }, { ground: { lax: "law" } })).toThrow(
      'bounda.personal-data.ts: automated decision "scoring" gives its ground under lax and leaves gdpr unanswered: add gdpr, or otherwise for the laws not named',
    );
  });
});

describe("a declaration under a law that reads a basis under its own name alone", () => {
  // It hands on what it is given, so that a test sees it.
  const readCategory: Law["readCategory"] = ({ written: { basis } }) => ({
    ...gdprReading.undeclared,
    basis: basis ?? null,
  });
  const terse = lawSaying("terse", {
    optional: ["basis"],
    ownName: ["basis"],
    readCategory: readCategory as typeof gdprReading.readCategory,
  });
  const conditioned = lawSaying("conditioned", {
    conditionForBasis: true,
    readCategory: readCategory as typeof gdprReading.readCategory,
  });
  const said = { retention: "30d", purposes: ["Serve the person"], sources: ["data-subject"] };
  const built = (laws: Parameters<typeof underAsWritten>[1], holds: string[], given: object) =>
    buildPersonalCategories({
      module: underAsWritten(
        {
          categories: { orders: { ...said, holds, ...given } },
          automatedDecisions: {},
        } as unknown as PersonalDataModule,
        laws,
      ),
      retention: null,
    }).of("orders");

  it("reads none of a basis given for the others, and its own", () => {
    expect(built([gdpr, terse], ["identifiers"], { basis: "contract" })?.under).toMatchObject({
      gdpr: { basis: "contract" },
      terse: { basis: null },
    });
    const basis = { terse: "legal-obligation", otherwise: "contract" };
    const kept = built([gdpr, terse], ["identifiers"], { basis });
    expect(kept?.under).toMatchObject({
      gdpr: { basis: "contract" },
      terse: { basis: "legal-obligation" },
    });
    expect(kept?.survives).toEqual(KEPT);
  });

  it("refuses one given alone where the others read the condition in special instead", () => {
    const special = { condition: "explicit-consent" };
    expect(built([conditioned, terse], ["health"], { special })?.under.terse).toMatchObject({
      basis: null,
    });
    expect(() => built([conditioned, terse], ["health"], { basis: "contract", special })).toThrow(
      'bounda.personal-data.ts: category "orders" gives its basis "contract" alone, while terse reads one under its own name only: give one per law, { terse: … }, where terse may be left out',
    );
  });
});

describe("a declaration under a law that asks by what a category holds", () => {
  // It asks for a condition on a kind the GDPR does not call special, and reads no basis beside it.
  // It hands on what it is given, so that a test sees it.
  const own = lawSaying("own", {
    specialKinds: [...SPECIAL_CATEGORY_KINDS, "biometric-not-identifying"],
    conditionForBasis: true,
    norms: { special: ["legal-claims"] },
    readCategory: ({ written: { basis, special } }) => ({
      basis: (basis ?? null) as "contract" | null,
      special: (special ?? null) as { condition: "legal-claims" } | null,
      criminal: null,
      erasureExemption: null,
    }),
    keeps: ({ basis, special }) => {
      const kept = basis === "legal-obligation" || special?.condition === "legal-claims";
      return { obliged: kept, request: kept, objection: kept };
    },
  });
  const silent = lawSaying("silent", {
    fields: ["kind"],
    readCategory: () => gdprReading.undeclared,
  });
  const said = { retention: "30d", purposes: ["Serve the person"], sources: ["data-subject"] };
  const AT = 'bounda.personal-data.ts: category "orders"';
  const CLAIMS = { condition: "legal-claims" };
  const CONSENT = { condition: "explicit-consent" };
  const built = (laws: Parameters<typeof underAsWritten>[1], holds: string[], given: object) =>
    buildPersonalCategories({
      module: underAsWritten(
        {
          categories: { orders: { ...said, holds, ...given } },
          automatedDecisions: {},
        } as unknown as PersonalDataModule,
        laws,
      ),
      retention: null,
    }).of("orders");
  const refused = (...args: Parameters<typeof built>): string => {
    try {
      built(...args);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigurationError);
      return (error as Error).message;
    }
    throw new Error("expected a refusal");
  };

  it("gives a basis alone or as otherwise to the laws that read one of what it holds", () => {
    const special = { gdpr: CONSENT, own: CONSENT };
    expect(built([gdpr, own], ["health"], { basis: "contract", special })?.under).toMatchObject({
      gdpr: { basis: "contract", special: CONSENT },
      own: { basis: null, special: CONSENT },
    });
    expect(built([gdpr, own], ["identifiers"], { basis: "contract" })?.under).toMatchObject({
      gdpr: { basis: "contract" },
      own: { basis: "contract" },
    });
    const third = lawSaying("third", {});
    expect(
      built([gdpr, third, own], ["health"], {
        basis: { third: "consent", otherwise: "contract" },
        special: CONSENT,
      })?.under,
    ).toMatchObject({
      gdpr: { basis: "contract" },
      third: { basis: "consent" },
      own: { basis: null },
    });
  });

  it("refuses a basis under the name of a law that reads its condition, or for no law", () => {
    const special = CONSENT;
    for (const basis of [{ own: "contract" }, { gdpr: "contract", own: "contract" }]) {
      expect(refused([gdpr, own], ["health"], { basis, special })).toBe(
        `${AT} gives its basis for own, which reads the condition in special in its place: leave own out`,
      );
    }
    for (const laws of [[own], [own, silent]]) {
      expect(refused(laws, ["health"], { basis: "contract", special })).toBe(
        `${AT} gives its basis, which no law the app is under reads beside the condition in special: leave basis out`,
      );
      expect(built(laws, ["health"], { special })?.under.own).toMatchObject({ basis: null });
    }
    expect(
      refused([gdpr, own, silent], ["health"], { basis: { silent: "contract" }, special }),
    ).toBe(`${AT} gives its basis for silent, which has no basis of its own: leave silent out`);
    expect(refused([gdpr, own], ["identifiers"], { basis: { gdpr: "contract" } })).toBe(
      `${AT} gives its basis under gdpr and leaves own unanswered: add own, or otherwise for the laws not named`,
    );
  });

  it("asks for a condition only the laws that ask for one of what it holds", () => {
    const holds = ["biometric-not-identifying"];
    for (const special of [CONSENT, { own: CONSENT }]) {
      expect(built([gdpr, own], holds, { basis: "contract", special })?.under).toMatchObject({
        gdpr: { basis: "contract", special: null },
        own: { basis: null, special: CONSENT },
      });
    }
    const refusing = (special: object) =>
      refused([gdpr, own, silent], holds, { basis: "contract", special });
    expect(refusing({ gdpr: CONSENT, own: CONSENT })).toBe(
      `${AT} gives its special for gdpr, which asks for none of what it holds: leave gdpr out`,
    );
    expect(refusing({ own: CONSENT, silent: CONSENT })).toBe(
      `${AT} gives its special for silent, which has no special of its own: leave silent out`,
    );
    expect(refusing(CLAIMS)).toBe(
      `${AT} gives its special "legal-claims" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { own: { … } }`,
    );
    expect(refused([gdpr, own], ["health"], { basis: "contract", special: { own: CONSENT } })).toBe(
      `${AT} gives its special under own and leaves gdpr unanswered: add gdpr, or otherwise for the laws not named`,
    );
  });

  it("asks for an exemption every law that has it, whatever each calls special", () => {
    const claimed = "archiving-research-or-statistics";
    const given = {
      basis: "contract",
      processedFor: ["statistics"],
      special: CONSENT,
      erasureExemption: { gdpr: claimed, own: claimed },
    };
    expect(built([gdpr, own], ["biometric-not-identifying"], given)?.under).toMatchObject({
      gdpr: { erasureExemption: claimed },
    });
  });

  it("leaves each law to refuse a condition where none asks for one", () => {
    expect(
      refused([gdpr, own], ["identifiers"], { basis: "contract", special: CONSENT }),
    ).toContain(`${AT}, under gdpr, gives special, while its holds names no special category`);
  });

  it("keeps by the condition of the law that reads it, and finds what contradicts it", () => {
    const holds = ["biometric-not-identifying"];
    const special = { own: CLAIMS };
    expect(built([gdpr, own], holds, { basis: "contract", special })?.survives).toEqual(KEPT);
    expect(
      built([gdpr, own], holds, { basis: "contract", special: { own: CONSENT } })?.survives,
    ).toEqual(FORGOTTEN);
    expect(refused([gdpr, own], holds, { basis: "consent", special })).toBe(
      `${AT} must be kept under own, while under gdpr it is on consent, which a withdrawal ends: declare two categories`,
    );
  });
});

describe("a category held while an objection is weighed", () => {
  const built = buildPersonalCategories({
    retention: null,
    module: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        profile: {
          basis: "consent",
          retention: "30d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
  });

  it("is the default category, and no category that declares neither a basis nor a ground an objection weighs", () => {
    const profile = built.of("profile") as PersonalCategory;
    expect(isDefaultCategory(built.default)).toBe(true);
    expect(built.default.pendsObjection).toBe(true);
    expect(isDefaultCategory({ ...profile, under: read() })).toBe(false);
    expect(profile.pendsObjection).toBe(false);
    expect(gdpr.pendsObjection({ ...profile, under: read() })).toBe(false);
  });
});

describe("checkMarkedCategories", () => {
  const categories = buildPersonalCategories({
    module: {
      laws: ["gdpr"],
      automatedDecisions: {},
      categories: {
        profile: {
          basis: "consent",
          retention: "1d",
          purposes: ["Serve the person"],
          holds: ["identifiers"],
          sources: ["data-subject"],
        },
      },
    },
    retention: null,
  });
  const marked = (fields: Record<string, string>) => ({ personal: { categories: fields } });
  const check = (
    places: Partial<Omit<Parameters<typeof checkMarkedCategories>[0], "categories">>,
  ): void =>
    checkMarkedCategories({
      categories,
      aggregates: { byName: {} },
      processes: { all: [] },
      readModels: {},
      ...places,
    });

  it("lets through marks in a category the app has, and fields without a mark", () => {
    expect(() =>
      check({
        aggregates: {
          byName: {
            customer: {
              eventsByType: { CustomerRegistered: marked({ email: "profile", note: "default" }) },
              commands: { RegisterCustomer: { personal: null } },
            },
          },
        },
        processes: { all: [{ name: "onboarding", ...marked({ email: "profile" }) }] },
        readModels: {
          directory: { fields: { email: { category: "profile" }, id: { category: null } } },
        },
      }),
    ).not.toThrow();
  });

  it("names where a mark is in a category the app does not declare", () => {
    const refused = (places: Parameters<typeof check>[0]): string => {
      try {
        check(places);
      } catch (error) {
        expect(error).toBeInstanceOf(ConfigurationError);
        return (error as Error).message;
      }
      throw new Error("expected a refusal");
    };
    const unknown =
      'is marked personal in the category "billing", which bounda.personal-data.ts does not declare';
    expect(
      refused({
        aggregates: {
          byName: {
            order: { eventsByType: { OrderPlaced: marked({ address: "billing" }) }, commands: {} },
          },
        },
      }),
    ).toBe(`Event order.OrderPlaced, field "address" ${unknown}`);
    expect(
      refused({
        aggregates: {
          byName: {
            order: { eventsByType: {}, commands: { PlaceOrder: marked({ address: "billing" }) } },
          },
        },
      }),
    ).toBe(`Command order.PlaceOrder, field "address" ${unknown}`);
    expect(
      refused({ processes: { all: [{ name: "payment", ...marked({ address: "billing" }) }] } }),
    ).toBe(`State of process payment, field "address" ${unknown}`);
    expect(
      refused({ readModels: { orders: { fields: { address: { category: "billing" } } } } }),
    ).toBe(`Read model orders, field "address" ${unknown}`);
  });

  it("checks one category at a time", () => {
    expect(() => checkCategory({ categories, category: "profile", at: "x" })).not.toThrow();
    expect(() => checkCategory({ categories, category: "default", at: "x" })).not.toThrow();
    expect(() => checkCategory({ categories, category: "nope", at: "x" })).toThrow(
      ConfigurationError,
    );
  });
});

describe("a retired category", () => {
  const declaration = {
    basis: "legal-obligation",
    retention: "6y",
    purposes: ["Bill the person"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  };
  const categories = buildPersonalCategories({
    module: module({
      profile: { ...declaration, basis: "consent", retention: "30d" },
      invoices: { ...declaration, retired: true },
    }),
    retention: null,
    recorded: ["default", "profile", "invoices"],
  });

  it("keeps its whole declaration, its retention and exemptions, among the declared ones", () => {
    expect(categories.of("invoices")).toEqual({
      name: "invoices",
      retention: { months: 72, ms: 0 },
      purposes: ["Bill the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
      processedFor: [],
      under: read({ basis: "legal-obligation" }),
      retired: true,
      claiming: [],
      survives: KEPT,
      objectable: false,
      pendsObjection: false,
    });
    expect(categories.declared.map(({ name, retired }) => [name, retired])).toEqual([
      ["profile", false],
      ["invoices", true],
    ]);
    expect(categories.ahead("invoices")).toBe(false);
  });

  it("is retired with true alone", () => {
    expect(refusal({ invoices: { ...declaration, retired: false } })).toBe(
      'bounda.personal-data.ts: category "invoices" must give retired as true, or leave it out',
    );
    expect(refusal({ invoices: { ...declaration, retired: "yes" } })).toBe(
      'bounda.personal-data.ts: category "invoices" must give retired as true, or leave it out',
    );
  });

  it("is decided on by no automated decision", () => {
    expect(
      refusal(
        { invoices: { ...declaration, retired: true } },
        {
          dunning: {
            categories: ["default", "invoices"],
            logic: "Overdue invoices are sent to collection",
            significance: "A debt collection",
            consequences: "A collector calls",
            profiling: false,
            ground: "contract",
          },
        },
      ),
    ).toBe(
      'bounda.personal-data.ts: automated decision "dunning" decides on "invoices", which bounda.personal-data.ts retired: no decision is made on a retired category',
    );
  });

  it("marks no field", () => {
    expect(() =>
      checkCategory({
        categories,
        category: "invoices",
        at: 'Event order.OrderPaid, field "iban"',
      }),
    ).toThrow(
      new ConfigurationError(
        'Event order.OrderPaid, field "iban" is marked personal in the category "invoices", which bounda.personal-data.ts retired: mark it in a category in use',
      ),
    );
    expect(() =>
      checkMarkedCategories({
        categories,
        aggregates: { byName: {} },
        processes: { all: [] },
        readModels: { ledger: { fields: { iban: { category: "invoices" } } } },
      }),
    ).toThrow(
      'Read model ledger, field "iban" is marked personal in the category "invoices", which bounda.personal-data.ts retired',
    );
  });

  it("is named by a call, which may forget, restrict or lift what was marked in it", () => {
    expect(checkCategoryNames({ categories, asked: ["invoices"], operation: "forget" })).toEqual([
      "invoices",
    ]);
  });
});

// Declares profile, retires invoices.
const storeCategories = buildPersonalCategories({
  module: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      profile: {
        basis: "consent",
        retention: "30d",
        purposes: ["Serve the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
      },
      invoices: {
        basis: "legal-obligation",
        retention: "6y",
        purposes: ["Bill the person"],
        holds: ["identifiers"],
        sources: ["data-subject"],
        retired: true,
      },
    },
  },
  retention: null,
});

describe("checkRecordedCategories", () => {
  const categories = storeCategories;

  it("accepts the default category, and those the app declares or retired", () => {
    expect(() =>
      checkRecordedCategories({ categories, recorded: ["default", "profile", "invoices"] }),
    ).not.toThrow();
    expect(() => checkRecordedCategories({ categories, recorded: [] })).not.toThrow();
  });

  it("refuses those it neither declares nor retires, naming each, never saying the store holds keys of them", () => {
    const check = () =>
      checkRecordedCategories({
        categories,
        recorded: ["default", "legacy", "profile", "marketing"],
      });
    expect(check).toThrow(ConfigurationError);
    expect(check).toThrow(
      'bounda.personal-data.ts neither declares nor retires categories the store has recorded: "legacy", "marketing". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions',
    );
  });

  it("refuses those a forget ledger's unread entries name too, apart from those the store recorded", () => {
    const check = (recorded: readonly string[]) => () =>
      checkRecordedCategories({
        categories,
        recorded,
        unread: ["invoices", "legacy", "loyalty", "profile"],
      });
    expect(check(["default", "legacy"])).toThrow(
      'bounda.personal-data.ts neither declares nor retires categories the store has recorded: "legacy", and categories the forget ledger names in entries the database has yet to read: "loyalty". Newer code may declare them, or this code dropped them: deploy that code, or declare each again, its whole declaration with retired: true, which keeps what was marked in it under its retention and exemptions',
    );
    expect(check(["default"])).toThrow(
      'bounda.personal-data.ts neither declares nor retires categories the forget ledger names in entries the database has yet to read: "legacy", "loyalty". Newer code',
    );
    expect(() =>
      checkRecordedCategories({ categories, recorded: [], unread: ["profile", "invoices"] }),
    ).not.toThrow();
  });
});

describe("checkAppliedCategories", () => {
  const categories = storeCategories;

  it("refuses entries applied by hand that name a category the app neither declares nor retires, naming the entries", () => {
    const forgetting = (eventId: string, named: readonly string[] | null) => ({
      personId: "c-1",
      categories: named,
      eventId,
      forgottenAt: "2026-03-01T00:00:00.000Z",
      reason: "requested" as const,
    });
    let refused: unknown;
    try {
      checkAppliedCategories({
        categories,
        entries: [forgetting("e-1", ["loyalty", "profile"]), forgetting("e-2", ["loyalty"])],
      });
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ValidationError);
    expect(refused).toMatchObject({
      message:
        'applyAgain names categories the app does not have: "loyalty". Applying an entry records what it names, which the next start of this code would refuse: deploy code that declares them, or declare each again, its whole declaration with retired: true, first',
      issues: [{ path: ["entries"], message: "Expected categories the app declares or retires" }],
    });
    expect(() =>
      checkAppliedCategories({
        categories,
        entries: [forgetting("e-3", ["profile", "invoices"]), forgetting("e-4", null)],
      }),
    ).not.toThrow();
  });
});

describe("formatRetention", () => {
  it("writes a retention in the largest unit that divides it", () => {
    const ms = (value: number) => formatRetention({ months: 0, ms: value });
    expect(ms(2 * 86_400_000)).toBe("2d");
    expect(ms(3 * 3_600_000)).toBe("3h");
    expect(ms(90 * 60_000)).toBe("90m");
    expect(ms(5_000)).toBe("5s");
    expect(ms(1_500)).toBe("1500ms");
    expect(ms(0)).toBe("0d");
    expect(formatRetention({ months: 72, ms: 0 })).toBe("6y");
    expect(formatRetention({ months: 18, ms: 0 })).toBe("18mo");
    expect(formatRetention({ months: 1, ms: 0 })).toBe("1mo");
  });
});

describe("an app whose bounda.personal-data.ts leaves out a category's basis or retention", () => {
  const registryWith = (profile: object): Registry =>
    ({
      aggregates: {},
      readModels: {},
      personalData: { laws: ["gdpr"], automatedDecisions: {}, categories: { profile } },
    }) as unknown as Registry;

  it("does not start", async () => {
    const said = {
      purposes: ["Serve the person"],
      holds: ["identifiers"],
      sources: ["data-subject"],
    };
    await expect(
      createTestApp({ registry: registryWith({ retention: "1d", ...said }) }),
    ).rejects.toThrow(
      new ConfigurationError(
        'bounda.personal-data.ts: category "profile" must name its basis, one of "consent", "contract", "legal-obligation", "vital-interests", "public-task", "legitimate-interests"',
      ),
    );
    await expect(
      createTestApp({ registry: registryWith({ basis: "consent", ...said }) }),
    ).rejects.toThrow(
      new ConfigurationError(
        'bounda.personal-data.ts: category "profile" must give its retention as a duration, such as "30d", milliseconds, or whole months or years, such as "6y"',
      ),
    );
  });
});
