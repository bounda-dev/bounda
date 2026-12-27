import type { LawStatements } from "@bounda-dev/core";
import { FADP_PARTIAL_ADEQUACY, UK_PARTIAL_ADEQUACY } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { ccpaPrinter, fadpPrinter, lgpdPrinter, ukGdprPrinter } from "./law-output.ts";

type Category = LawStatements["uk-gdpr"]["category"];

const category = (said: Partial<Category>): Category => ({
  basis: "contract",
  special: null,
  criminal: null,
  erasureExemptions: [],
  ...said,
});

const { safeguard: _safeguard, ...bridge } = UK_PARTIAL_ADEQUACY.US;
const toUnitedStates = {
  safeguard: "uk-us-data-bridge",
  article: "45A",
  regime: "US",
  partialAdequacy: bridge,
} as const;

describe("the UK GDPR's words in a record", () => {
  it("name the law in the title, and leave the policy documents to the controller", () => {
    const { title, heading, opening } = ukGdprPrinter.record({ article: "30", withheld: [] });
    expect(title).toBe("UK GDPR article 30");
    expect(heading).toBe("Record of processing activities (United Kingdom)");
    expect(opening).toContain("the appropriate policy documents the conditions below ask for");
    expect(
      ukGdprPrinter.withheld(
        { article: "30", withheld: [{ reason: "rights-of-others", article: "15(4)" }] },
        ["rights-of-others"],
      ),
    ).toBe("article 15(4)");
  });

  it("say which paragraph of Schedule 1 a condition meets and whether it asks for a policy document", () => {
    const special = (said: Omit<NonNullable<Category["special"]>, "kinds">) =>
      ukGdprPrinter.category(category({ special: { kinds: ["health"], ...said } })).special;
    expect(
      special({
        condition: "insurance",
        article: "9(2)(g)",
        paragraph: "20",
        policyDocument: { exception: null },
      }),
    ).toBe(
      "health, on insurance (article 9(2)(g); DPA 2018, schedule 1, paragraph 20), with an appropriate policy document",
    );
    expect(
      special({
        condition: "legal-claims",
        article: "9(2)(f)",
        paragraph: null,
        policyDocument: null,
      }),
    ).toBe("health, on legal-claims (article 9(2)(f))");
  });

  it("say the same of criminal data, with when the policy document is not asked for", () => {
    const criminal = (said: NonNullable<Category["criminal"]>) =>
      ukGdprPrinter.category(category({ criminal: said })).criminal;
    expect(
      criminal({
        authority: "unlawful-acts",
        paragraph: "10",
        policyDocument: { exception: "disclosing the data to a competent authority" },
      }),
    ).toBe(
      "under unlawful-acts (article 10; DPA 2018, schedule 1, paragraph 10), with an appropriate policy document, but for disclosing the data to a competent authority",
    );
    expect(
      criminal({ authority: "official-authority", paragraph: null, policyDocument: null }),
    ).toBe("under official-authority (article 10)");
  });

  it("say nothing of what a category has none of", () => {
    expect(ukGdprPrinter.category(category({ basis: null }))).toEqual({
      basis: "no basis declared",
      special: null,
      criminal: null,
      exemptions: null,
    });
    expect(
      ukGdprPrinter.category(
        category({ erasureExemptions: [{ exemption: "legal-claims", article: "17(3)(e)" }] }),
      ).exemptions,
    ).toBe("legal-claims (article 17(3)(e))");
  });

  it("say a decision on no special categories of data has no ground asked", () => {
    expect(ukGdprPrinter.decision({ ground: "law" })).toBe("law");
    expect(ukGdprPrinter.decision({ ground: null })).toBe(
      "no special categories of data, so no ground asked",
    );
  });

  it("tell a transfer with the condition of its decision, of a recipient and of a store", () => {
    expect(ukGdprPrinter.recipient({ kind: "processor", transfer: null })).toEqual({
      kind: "processor",
      transfer: null,
    });
    const { transfer } = ukGdprPrinter.recipient({ kind: "processor", transfer: toUnitedStates });
    expect(transfer).toContain("uk-us-data-bridge (article 45A)");
    expect(transfer).toContain(bridge.condition);
    expect(ukGdprPrinter.store({ transfer: null })).toBeNull();
    expect(ukGdprPrinter.store({ transfer: toUnitedStates })).toContain("SI 2023/1028");
  });
});

type SwissCategory = LawStatements["fadp"]["category"];

const swiss = (said: Partial<SwissCategory>): SwissCategory => ({
  basis: null,
  sensitive: null,
  erasureExemptions: [],
  ...said,
});

describe("the FADP's words in a record", () => {
  it("name the law in the title, and leave the countries of an area to the controller", () => {
    const { title, heading, opening } = fadpPrinter.record({ article: "12", withheld: [] });
    expect(title).toBe("FADP article 12");
    expect(heading).toBe("Record of processing activities (Switzerland)");
    expect(opening).toContain("the country of a store whose location names only an area");
    expect(
      fadpPrinter.withheld(
        { article: "12", withheld: [{ reason: "rights-of-others", article: "26(1)(b)" }] },
        ["rights-of-others"],
      ),
    ).toBe("article 26(1)(b)");
  });

  it("say no basis is asked, what is sensitive, and what keeps a category, with no word on criminal data apart", () => {
    expect(fadpPrinter.headings.criminal).toBeNull();
    expect(fadpPrinter.category(swiss({}))).toEqual({
      basis: "no basis declared, none asked",
      special: null,
      criminal: null,
      exemptions: null,
    });
    expect(
      fadpPrinter.category(
        swiss({
          basis: "contract",
          sensitive: { kinds: ["health", "criminal-records"] },
          erasureExemptions: [{ exemption: "legal-claims", article: "31(1)" }],
        }),
      ),
    ).toEqual({
      basis: "contract",
      special: "health, criminal-records",
      criminal: null,
      exemptions: "legal-claims (article 31(1))",
    });
  });

  it("say a decision that declares no ground is asked none", () => {
    expect(fadpPrinter.decision({ ground: "explicit-consent" })).toBe("explicit-consent");
    expect(fadpPrinter.decision({ ground: null })).toBe("no ground declared, none asked");
  });

  it("name the country a recipient's data goes to, one of the EEA included, and a store's when its location says it", () => {
    const adequate = { safeguard: "adequacy", article: "16(1)", partialAdequacy: null } as const;
    expect(
      fadpPrinter.recipient({
        kind: "processor",
        transfer: { ...adequate, country: "FR", regime: "EEA" },
      }),
    ).toEqual({
      kind: "processor",
      transfer: "transferred to FR under adequacy (article 16(1))",
    });
    expect(fadpPrinter.recipient({ kind: "third-party", transfer: null }).transfer).toBeNull();
    expect(fadpPrinter.store({ transfer: { ...adequate, country: "FR", regime: "EEA" } })).toBe(
      "transferred to FR under adequacy (article 16(1))",
    );
    expect(fadpPrinter.store({ transfer: { ...adequate, country: null, regime: "EEA" } })).toBe(
      "transferred to the EEA under adequacy (article 16(1))",
    );
    expect(fadpPrinter.store({ transfer: null })).toBeNull();
    const { safeguard, ...partialAdequacy } = FADP_PARTIAL_ADEQUACY.US;
    const toUnitedStates = fadpPrinter.store({
      transfer: { safeguard, article: "16(1)", country: "US", regime: "US", partialAdequacy },
    });
    expect(toUnitedStates).toContain("swiss-us-data-privacy-framework (article 16(1))");
    expect(toUnitedStates).toContain(
      `verify the provider keeping it is ${partialAdequacy.condition}`,
    );
  });

  it("note the sensitive data disclosed to a third party with no basis declared, and no other", () => {
    const health = { sensitive: { kinds: ["health"] } } as const;
    const categories = [
      { name: "care", said: swiss(health) },
      { name: "account", said: swiss({}) },
      { name: "study", said: swiss({ ...health, basis: "consent" }) },
      { name: "records", said: swiss({ sensitive: { kinds: ["criminal-records"] } }) },
    ];
    expect(fadpPrinter.receiving({ kind: "third-party", transfer: null }, categories)).toBe(
      "sensitive personal data disclosed to a third party with no basis declared (article 30(2)(c)): care, records",
    );
    expect(fadpPrinter.receiving({ kind: "processor", transfer: null }, categories)).toBeNull();
    expect(
      fadpPrinter.receiving({ kind: "third-party", transfer: null }, categories.slice(1, 3)),
    ).toBeNull();
  });
});

type BrazilianCategory = LawStatements["lgpd"]["category"];

const brazilian = (said: Partial<BrazilianCategory>): BrazilianCategory => ({
  basis: null,
  sensitive: null,
  erasureExemptions: [],
  ...said,
});

describe("the LGPD's words in a record", () => {
  it("name the law in the title, and the article behind what an export holds back", () => {
    const { title, heading, opening } = lgpdPrinter.record({ article: "37", withheld: [] });
    expect(title).toBe("LGPD article 37");
    expect(heading).toBe("Record of processing operations (Brazil)");
    expect(opening).toContain("the country of a store whose location names only an area");
    expect(
      lgpdPrinter.withheld(
        { article: "37", withheld: [{ reason: "rights-of-others", article: "18" }] },
        ["rights-of-others"],
      ),
    ).toBe("article 18");
  });

  it("say the basis of ordinary data, and the condition that stands in for it of sensitive data", () => {
    expect(lgpdPrinter.headings.criminal).toBeNull();
    expect(lgpdPrinter.category(brazilian({ basis: "credit-protection" }))).toEqual({
      basis: "credit-protection",
      special: null,
      criminal: null,
      exemptions: null,
    });
    expect(lgpdPrinter.category(brazilian({})).basis).toBe("no basis declared");
    expect(
      lgpdPrinter.category(
        brazilian({
          sensitive: {
            kinds: ["health", "biometric-not-identifying"],
            condition: "legal-claims",
            article: "11(II)(d)",
          },
          erasureExemptions: [{ exemption: "legal-claims", article: "11(II)(d)" }],
        }),
      ),
    ).toEqual({
      basis: "none: the condition of article 11 stands in for it",
      special: "health, biometric-not-identifying, on legal-claims (article 11(II)(d))",
      criminal: null,
      exemptions: "legal-claims (article 11(II)(d))",
    });
  });

  it("say a decision is asked no ground, and note nothing of what a recipient receives", () => {
    expect(lgpdPrinter.decision({ ground: null })).toBe("no ground asked");
    expect(lgpdPrinter.receiving({ kind: "third-party", transfer: null }, [])).toBeNull();
  });

  it("name the country data goes to, one of the EEA included, and a store's when its location says it", () => {
    const adequate = { safeguard: "adequacy", article: "33(I)", partialAdequacy: null } as const;
    expect(
      lgpdPrinter.recipient({
        kind: "processor",
        transfer: { ...adequate, country: "FR", regime: "EEA" },
      }),
    ).toEqual({
      kind: "processor",
      transfer: "transferred to FR under adequacy (article 33(I))",
    });
    expect(lgpdPrinter.recipient({ kind: "third-party", transfer: null }).transfer).toBeNull();
    expect(lgpdPrinter.store({ transfer: { ...adequate, country: null, regime: "EEA" } })).toBe(
      "transferred to the EEA under adequacy (article 33(I))",
    );
    expect(
      lgpdPrinter.store({
        transfer: {
          safeguard: "brazilian-standard-clauses",
          article: "33(II)(b)",
          country: "US",
          regime: "US",
          partialAdequacy: null,
        },
      }),
    ).toBe("transferred to US under brazilian-standard-clauses (article 33(II)(b))");
    expect(lgpdPrinter.store({ transfer: null })).toBeNull();
  });
});

type CalifornianCategory = LawStatements["ccpa"]["category"];

describe("the CCPA's words in a record", () => {
  const said = {
    article: "1798.130(a)(5)",
    withheld: [
      { reason: "rights-of-others", article: "1798.145(k)" },
      { reason: "never-disclosed", article: "11 CCR 7024(d)" },
    ],
  } as const;
  const category = (given: Partial<CalifornianCategory>): CalifornianCategory => ({
    basis: null,
    enumerated: [],
    sensitive: null,
    erasureExemptions: [],
    ...given,
  });

  it("name the section in the title, and what the policy asks for beyond the app", () => {
    const { title, heading, opening } = ccpaPrinter.record(said);
    expect(title).toBe("CCPA section 1798.130(a)(5)");
    expect(heading).toBe("Personal information for the privacy policy (California)");
    expect(opening).toContain("what the business collects outside the app");
  });

  it("tell what an export holds back for others, and whenever it may quote what is never shown", () => {
    expect(ccpaPrinter.withheld(said, ["rights-of-others"])).toBe(
      "section 1798.145(k); and whenever it may quote data 11 CCR 7024(d) never lets be shown",
    );
  });

  it("say the categories of the act, what is sensitive with its points, and what is kept", () => {
    expect(
      ccpaPrinter.category(
        category({
          enumerated: [
            { letter: "A", name: "Identifiers" },
            { letter: "D", name: "Commercial information" },
          ],
          sensitive: { kinds: ["credentials", "health"], points: ["(1)(B)", "(2)(B)"] },
          erasureExemptions: [
            { exemption: "legal-obligation", article: "1798.105(d)(8)" },
            { exemption: "legal-claims", article: "1798.145(a)(1)(E)" },
          ],
        }),
      ),
    ).toEqual({
      basis: "(A) Identifiers; (D) Commercial information",
      special: "credentials, health (section 1798.140(ae)(1)(B), (2)(B))",
      criminal: null,
      exemptions:
        "legal-obligation (section 1798.105(d)(8)), legal-claims (section 1798.145(a)(1)(E))",
    });
    expect(ccpaPrinter.category(category({}))).toEqual({
      basis: "none from what it holds",
      special: null,
      criminal: null,
      exemptions: null,
    });
    expect(ccpaPrinter.headings.criminal).toBeNull();
  });

  it("say what a decision is about, and of no store nor recipient a transfer", () => {
    expect(ccpaPrinter.decision({ about: "housing" })).toBe("housing (11 CCR 7001(ddd))");
    expect(ccpaPrinter.decision({ about: "other" })).toBe("no significant subject");
    expect(ccpaPrinter.store({ transfer: null })).toBeNull();
    expect(ccpaPrinter.recipient({ kind: "contractor", transfer: null })).toEqual({
      kind: "contractor",
      transfer: null,
    });
    expect(ccpaPrinter.receiving({ kind: "third-party", transfer: null }, [])).toBeNull();
  });
});
