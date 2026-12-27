import { describe, expect, it } from "vitest";
import {
  CCPA_DECISION_SUBJECTS,
  CCPA_SENSITIVE_KINDS,
  CCPA_UNDISCLOSED_KINDS,
} from "../../modules/ccpa.ts";
import type { PersonalDataModule } from "../../modules/personal-data.ts";
import { PERSONAL_DATA_KINDS, type PersonalDataKind } from "../../modules/personal-data-kind.ts";
import type { CountryCode } from "../../modules/recipient.ts";
import { buildPersonalCategories } from "../personal-data/categories.ts";
import { ccpa } from "./ccpa.ts";

const said = {
  retention: "1y",
  purposes: ["Serve the person"],
  holds: ["identifiers"],
  sources: ["data-subject"],
};
const research = { processedFor: ["statistics"], erasureExemption: "consented-research" };

const decided = {
  categories: ["contact"],
  logic: "A score",
  significance: "Credit",
  consequences: "None",
  profiling: true,
  about: "financial-services",
};

const build = (categories: object, automatedDecisions: object = {}, laws = ["ccpa"]) =>
  buildPersonalCategories({
    retention: null,
    module: { laws, categories, automatedDecisions } as unknown as PersonalDataModule,
  });

const holding = (...holds: readonly PersonalDataKind[]) => {
  const category = build({ used: { ...said, holds } }).of("used");
  if (category === undefined) throw new Error("no category");
  return ccpa.category(category);
};

const built = build(
  {
    contact: said,
    accounts: { ...said, basis: "legal-obligation" },
    disputes: { ...said, erasureExemption: "legal-claims" },
    trial: { ...said, ...research },
    both: { ...said, basis: "legal-obligation", erasureExemption: "legal-claims" },
  },
  { scoring: decided, greeting: { ...decided, categories: ["trial"], about: "other" } },
);

const refusal = (category: object, decision?: object, laws?: string[]): string | null => {
  try {
    build(
      { used: { ...said, ...category } },
      decision === undefined ? {} : { scoring: { ...decided, categories: ["used"], ...decision } },
      laws,
    );
  } catch (error) {
    return (error as Error).message;
  }
  return null;
};

const AT = 'bounda.personal-data.ts: category "used"';
const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';

describe("what the CCPA says of a category", () => {
  it("names the categories of the act each kind falls in, by their letter", () => {
    expect(
      Object.fromEntries(
        PERSONAL_DATA_KINDS.filter(
          (kind) => !CCPA_UNDISCLOSED_KINDS.some((one) => one === kind),
        ).map((kind) => [
          kind,
          holding(kind)
            .enumerated.map(({ letter }) => letter)
            .join(""),
        ]),
      ),
    ).toMatchInlineSnapshot(`
      {
        "administrative-sanctions": "",
        "approximate-location": "G",
        "beliefs": "C",
        "biometric-not-identifying": "",
        "citizenship-or-immigration": "C",
        "criminal-records": "",
        "demographics": "C",
        "education": "BJ",
        "employment": "BI",
        "ethnicity": "C",
        "finances": "B",
        "genetic": "C",
        "health": "BC",
        "identifiers": "AB",
        "inferences": "K",
        "intimate-life": "",
        "location": "G",
        "neural": "",
        "online-activity": "F",
        "photos-or-recordings": "H",
        "political-views": "",
        "private-messages": "",
        "purchases": "D",
        "sexuality": "C",
        "social-assistance": "",
        "union-membership": "",
      }
    `);
    expect(
      CCPA_UNDISCLOSED_KINDS.map((kind) => [
        kind,
        holding(kind)
          .enumerated.map(({ letter }) => letter)
          .join(""),
      ]),
    ).toEqual([
      ["government-ids", "AB"],
      ["bank-or-card-numbers", "B"],
      ["health-ids", "B"],
      ["credentials", ""],
      ["biometric", "E"],
    ]);
    expect(holding("employment", "purchases").enumerated).toEqual([
      {
        letter: "B",
        name: "Personal information described in subdivision (e) of Section 1798.80",
      },
      { letter: "D", name: "Commercial information" },
      { letter: "I", name: "Professional or employment-related information" },
    ]);
  });

  it("tells what is sensitive by its point of the act, each once", () => {
    expect(
      Object.fromEntries(
        CCPA_SENSITIVE_KINDS.map((kind) => [kind, holding(kind).sensitive?.points.join()]),
      ),
    ).toEqual({
      "government-ids": "(1)(A)",
      credentials: "(1)(B)",
      // An account's number alone opens nothing.
      "bank-or-card-numbers": undefined,
      location: "(1)(C)",
      ethnicity: "(1)(D)",
      "citizenship-or-immigration": "(1)(D)",
      beliefs: "(1)(D)",
      "union-membership": "(1)(D)",
      "private-messages": "(1)(E)",
      genetic: "(1)(F)",
      neural: "(1)(G)",
      biometric: "(2)(A)",
      health: "(2)(B)",
      "health-ids": "(2)(B)",
      sexuality: "(2)(C)",
    });
    expect(holding("bank-or-card-numbers", "credentials").sensitive).toEqual({
      kinds: ["credentials", "bank-or-card-numbers"],
      points: ["(1)(B)"],
    });
    expect(holding("identifiers", "health", "beliefs", "ethnicity").sensitive).toEqual({
      kinds: ["ethnicity", "beliefs", "health"],
      points: ["(1)(D)", "(2)(B)"],
    });
    expect(holding("approximate-location", "political-views", "criminal-records").sensitive).toBe(
      null,
    );
  });

  it("deduces nothing of the default category, whose data nobody named", () => {
    expect(ccpa.category(built.default)).toEqual({
      basis: null,
      enumerated: [],
      sensitive: null,
      erasureExemptions: [],
    });
  });

  it("keeps past a deletion an obligation, claims and consented research, and only that", () => {
    expect(
      built.all.map((each) => [
        each.name,
        ccpa.keeps(each),
        ccpa.category(each).erasureExemptions.map((one) => `${one.exemption} ${one.article}`),
      ]),
    ).toEqual([
      ["default", { obliged: false, request: false, objection: false }, []],
      ["contact", { obliged: false, request: false, objection: false }, []],
      [
        "accounts",
        { obliged: true, request: true, objection: true },
        ["legal-obligation 1798.105(d)(8)"],
      ],
      [
        "disputes",
        { obliged: false, request: true, objection: true },
        ["legal-claims 1798.145(a)(1)(E)"],
      ],
      [
        "trial",
        { obliged: false, request: true, objection: true },
        ["consented-research 1798.105(d)(6)"],
      ],
      [
        "both",
        { obliged: true, request: true, objection: true },
        ["legal-obligation 1798.105(d)(8)", "legal-claims 1798.145(a)(1)(E)"],
      ],
    ]);
  });

  it("ends nothing on a consent withdrawn, and weighs no objection", () => {
    for (const each of built.all) {
      expect(ccpa.ends(each), each.name).toBeNull();
      expect(ccpa.objectable(each), each.name).toBe(false);
      expect(ccpa.pendsObjection(each), each.name).toBe(false);
    }
  });
});

describe("the rights under the CCPA", () => {
  const rightsWith = (decisions = built.decisions) =>
    ccpa.export({ categories: { all: built.all, declared: built.all.slice(1) }, decisions });

  it("reach each what the law gives them over, those of a decision for a significant one alone", () => {
    expect(rightsWith()).toEqual({
      rights: [
        { right: "know", article: "1798.110", categories: null },
        { right: "know", article: "1798.115", categories: null },
        { right: "deletion", article: "1798.105", categories: ["default", "contact"] },
        { right: "correction", article: "1798.106", categories: null },
        { right: "portable-copy", article: "1798.130(a)(3)(B)(iii)", categories: null },
        { right: "no-retaliation", article: "1798.125", categories: null },
        { right: "decision-access", article: "11 CCR 7222", categories: ["contact"] },
        { right: "decision-opt-out", article: "11 CCR 7221", categories: ["contact"] },
        { right: "complaint", article: "11 CCR 7300", categories: null },
      ],
      withheld: [
        { reason: "rights-of-others", article: "1798.145(k)" },
        { reason: "never-disclosed", article: "11 CCR 7024(d)" },
      ],
    });
    const insignificant = built.decisions.filter(({ name }) => name === "greeting");
    expect(rightsWith(insignificant).rights.map(({ right }) => right)).toEqual([
      "know",
      "know",
      "deletion",
      "correction",
      "portable-copy",
      "no-retaliation",
      "complaint",
    ]);
  });
});

describe("a declaration under the CCPA", () => {
  it("asks for no basis, and refuses any but an obligation", () => {
    expect(refusal({})).toBeNull();
    expect(refusal({ basis: "legal-obligation" })).toBeNull();
    expect(refusal({ basis: "contract" })).toBe(
      `${AT} must name as its basis "legal-obligation", the only one ccpa reads, or leave it out`,
    );
  });

  it("refuses an exemption it has not, and research without the purpose", () => {
    expect(refusal({ erasureExemption: "public-health" })).toBe(
      `${AT} must name as its erasureExemption one of "legal-claims", "consented-research"`,
    );
    for (const processedFor of [
      undefined,
      ["archiving-in-the-public-interest"],
      ["inferring-characteristics"],
    ]) {
      expect(refusal({ ...research, processedFor })).toBe(
        `${AT} claims consented-research (section 1798.105(d)(6)), which needs one of "scientific-or-historical-research", "statistics" in processedFor`,
      );
    }
    expect(
      refusal({ ...research, processedFor: ["scientific-or-historical-research"] }),
    ).toBeNull();
  });

  it("refuses to infer characteristics from what is sensitive", () => {
    const processedFor = ["inferring-characteristics"];
    expect(refusal({ processedFor })).toBeNull();
    expect(refusal({ holds: ["bank-or-card-numbers"], processedFor })).toBeNull();
    expect(refusal({ holds: ["health", "purchases"], processedFor })).toBe(
      `${AT} holds "health", sensitive personal information (section 1798.140(ae)), and is processed for inferring-characteristics, which gives the person a right to limit it that Bounda has no way for yet (section 1798.121): infer from a category that holds none, or leave inferring-characteristics out`,
    );
    expect(
      refusal(
        {
          basis: "contract",
          holds: ["health"],
          special: { condition: "made-public" },
          processedFor,
        },
        undefined,
        ["gdpr"],
      ),
    ).toBeNull();
  });

  it("keeps what it never discloses apart from every other kind", () => {
    for (const kind of CCPA_UNDISCLOSED_KINDS) {
      expect(refusal({ holds: [kind] }), kind).toBeNull();
      expect(refusal({ holds: [kind, "identifiers"] }), kind).toContain(AT);
    }
    expect(refusal({ holds: [...CCPA_UNDISCLOSED_KINDS] })).toBeNull();
  });

  it("asks what a decision is about, in its own words, and another law nothing", () => {
    for (const about of CCPA_DECISION_SUBJECTS) expect(refusal({}, { about }), about).toBeNull();
    for (const about of [undefined, "credit"]) {
      expect(refusal({}, { about })).toBe(
        `${DECISION} must say in about what it decides, one of "financial-services", "housing", "education", "employment", "healthcare", "other"`,
      );
    }
    expect(built.decisions.map((each) => ccpa.decision(each))).toEqual([
      { about: "financial-services" },
      { about: "other" },
    ]);
    expect(refusal({}, { ground: "contract" })).toBe(
      `${DECISION} gives its ground, which no law the app is under has: leave ground out`,
    );
    const both = ["gdpr", "ccpa"];
    const basis = { gdpr: "contract" };
    expect(refusal({ basis }, { ground: "contract" }, both)).toBeNull();
    expect(refusal({ basis }, { ground: "contract", about: { ccpa: "housing" } }, both)).toBeNull();
    expect(refusal({ basis: "contract" }, { ground: "contract", about: "housing" }, ["gdpr"])).toBe(
      `${DECISION} gives its about, which no law the app is under has: leave about out`,
    );
  });

  it("takes a basis beside another law under its own name alone", () => {
    const both = ["gdpr", "ccpa"];
    const under = (basis: unknown) =>
      build({ used: { ...said, basis } }, {}, both).of("used")?.under as
        | Readonly<Record<string, unknown>>
        | undefined;
    // Given alone it answers for the GDPR, and leaves the CCPA none.
    for (const basis of ["contract", { gdpr: "legal-obligation" }]) {
      expect(under(basis)).toMatchObject({ ccpa: { basis: null } });
    }
    expect(refusal({ basis: "legal-obligation" }, undefined, both)).toBe(
      `${AT} gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, ccpa: … }, where ccpa may be left out`,
    );
    expect(
      refusal({ basis: { gdpr: "legal-obligation", ccpa: "legal-obligation" } }, undefined, both),
    ).toBeNull();
  });
});

describe("a recipient under the CCPA", () => {
  const read = (kind: string, safeguard?: string) =>
    ccpa.recipient({
      kind,
      country: "IE" as CountryCode,
      safeguard,
      fail: (message) => {
        throw new Error(message);
      },
    });

  it("is told who it is to the business, wherever it is", () => {
    for (const kind of ["service-provider", "contractor", "third-party"]) {
      expect(read(kind)).toEqual({ kind, transfer: null });
    }
    expect(() => read("processor")).toThrow(
      'recipient.kind "processor" is none of "service-provider", "contractor", "third-party"',
    );
  });

  it("is never one the data is sold to or shared with", () => {
    for (const kind of ["sale", "sharing"]) {
      expect(() => read(kind)).toThrow(
        `recipient.kind is "${kind}", and Bounda does not admit selling or sharing personal data under ccpa: it has no way yet for a person to opt out of it (section 1798.120)`,
      );
    }
  });

  it("takes no safeguard, nor does a store", () => {
    expect(() => read("contractor", "adequacy")).toThrow("so recipient takes no safeguard");
    expect(ccpa.takesSafeguard("CN" as CountryCode)).toBe(false);
    const path = "storage";
    expect(() => ccpa.storeSafeguard({ path, safeguard: "adequacy" })).toThrow(
      "storage declares a safeguard, and ccpa has no rule on keeping data in another country: remove its safeguard",
    );
    expect(ccpa.storeSafeguard({ path, safeguard: undefined })).toBeUndefined();
  });

  it("is told the basis of what it receives, none for a category the app no longer has", () => {
    expect(ccpa.recipientCategory(built.of("accounts"))).toEqual({ basis: "legal-obligation" });
    expect(ccpa.recipientCategory(built.of("contact"))).toEqual({ basis: null });
    expect(ccpa.recipientCategory(undefined)).toEqual({ basis: null });
  });
});
