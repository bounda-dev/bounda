import { describe, expect, it } from "vitest";
import { FADP_PARTIAL_ADEQUACY } from "../../modules/fadp-transfer.ts";
import { PARTIAL_ADEQUACY, type RecipientLaws } from "../../modules/recipient.ts";
import { UK_PARTIAL_ADEQUACY } from "../../modules/uk-transfer.ts";
import { recipientLawsText, storedRecipientLawsOf } from "./recipient-laws.ts";

const { safeguard: framework, ...european } = PARTIAL_ADEQUACY.US;
const { safeguard: bridge, ...british } = UK_PARTIAL_ADEQUACY.US;

const both: RecipientLaws = {
  "uk-gdpr": {
    kind: "third-party",
    transfer: { safeguard: bridge, article: "45A", regime: "US", partialAdequacy: british },
  },
  gdpr: {
    kind: "processor",
    transfer: { safeguard: framework, article: "45", regime: "US", partialAdequacy: european },
  },
};

const read = (laws: unknown) => storedRecipientLawsOf(JSON.parse(JSON.stringify(laws)));

describe("what a store keeps of a recipient's laws", () => {
  it("is read back as each law said it, in its own words", () => {
    expect(storedRecipientLawsOf(JSON.parse(recipientLawsText(both)))).toEqual(both);
    for (const law of ["gdpr", "uk-gdpr"] as const) {
      const one = { [law]: both[law] };
      expect(read(one)).toEqual(one);
      expect(read({ [law]: { kind: "processor", transfer: null } })).toEqual({
        [law]: { kind: "processor", transfer: null },
      });
    }
  });

  it("is one text whatever order the laws and their fields come in", () => {
    const { gdpr, "uk-gdpr": uk } = both;
    const reversed = (value: unknown): unknown =>
      typeof value !== "object" || value === null
        ? value
        : Object.fromEntries(
            Object.entries(value)
              .reverse()
              .map(([key, held]) => [key, reversed(held)]),
          );
    expect(recipientLawsText(reversed({ gdpr, "uk-gdpr": uk }) as RecipientLaws)).toBe(
      recipientLawsText(both),
    );
  });

  it("is none where a law is given another's words, or is one this code does not admit", () => {
    expect(read({ "uk-gdpr": both.gdpr })).toBeNull();
    expect(read({ gdpr: both["uk-gdpr"] })).toBeNull();
    expect(read({ ...both, lgpd: both.gdpr })).toBeNull();
  });

  it("needs of a decision what its law tells of it alone", () => {
    const transfer = both["uk-gdpr"]?.transfer;
    const { covers: _covers, ...partial } = british;
    expect(
      read({
        "uk-gdpr": { kind: "processor", transfer: { ...transfer, partialAdequacy: partial } },
      }),
    ).toBeNull();
    // No decision of the United Kingdom has a CELEX number, and none is asked for.
    expect(british).not.toHaveProperty("celex");
  });
});

describe("what a store keeps of a recipient under the FADP", () => {
  const { safeguard, ...swiss } = FADP_PARTIAL_ADEQUACY.US;
  const transfer = {
    safeguard,
    article: "16(1)",
    regime: "US",
    partialAdequacy: swiss,
    country: "US",
  } as const;
  const said: RecipientLaws = { fadp: { kind: "third-party", transfer } };

  it("is read back with the country the data went to", () => {
    expect(storedRecipientLawsOf(JSON.parse(recipientLawsText(said)))).toEqual(said);
    const inside = { fadp: { kind: "processor", transfer: null } };
    expect(read(inside)).toEqual(inside);
    const { country, ...rest } = transfer;
    const reordered: RecipientLaws = {
      fadp: { transfer: { country, ...rest }, kind: "third-party" },
    };
    expect(recipientLawsText(reordered)).toBe(recipientLawsText(said));
  });

  it("is none without a country the code knows, or under another law's words", () => {
    const { country: _country, ...nowhere } = transfer;
    expect(read({ fadp: { kind: "processor", transfer: nowhere } })).toBeNull();
    expect(read({ fadp: { kind: "processor", transfer: { ...transfer, country: "XX" } } })).toBe(
      null,
    );
    expect(read({ fadp: both.gdpr })).toBeNull();
    expect(read({ fadp: { kind: "whim", transfer } })).toBeNull();
  });
});

describe("what a store keeps of a recipient under the LGPD", () => {
  const transfer = {
    safeguard: "brazilian-standard-clauses",
    article: "33(II)(b)",
    regime: "US",
    partialAdequacy: null,
    country: "US",
  } as const;
  const said: RecipientLaws = { lgpd: { kind: "processor", transfer } };

  it("is read back with the country the data went to", () => {
    expect(storedRecipientLawsOf(JSON.parse(recipientLawsText(said)))).toEqual(said);
  });

  it("is none with a partial decision, which the law has not, or under another law's words", () => {
    for (const partialAdequacy of [{}, { decision: "a", covers: "b", condition: "c" }]) {
      expect(
        read({ lgpd: { kind: "processor", transfer: { ...transfer, partialAdequacy } } }),
      ).toBe(null);
    }
    expect(
      read({ lgpd: { kind: "processor", transfer: { ...transfer, safeguard: "treaty" } } }),
    ).toBeNull();
  });
});

describe("what a store keeps of a recipient under the CCPA", () => {
  it("is read back with who it is to the business, and no transfer", () => {
    const said: RecipientLaws = { ccpa: { kind: "service-provider", transfer: null } };
    expect(storedRecipientLawsOf(JSON.parse(recipientLawsText(said)))).toEqual(said);
  });

  it("is none under another law's word, nor with a transfer", () => {
    for (const kind of ["processor", "sale", undefined]) {
      expect(read({ ccpa: { kind, transfer: null } })).toBeNull();
    }
    expect(read({ ccpa: { kind: "contractor", transfer: { safeguard: "adequacy" } } })).toBeNull();
    expect(read({ ccpa: { kind: "contractor" } })).toBeNull();
  });
});
