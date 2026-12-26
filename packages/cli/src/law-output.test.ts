import type { LawStatements } from "@bounda-dev/core";
import { UK_PARTIAL_ADEQUACY } from "@bounda-dev/core";
import { describe, expect, it } from "vitest";
import { ukGdprPrinter } from "./law-output.ts";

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
