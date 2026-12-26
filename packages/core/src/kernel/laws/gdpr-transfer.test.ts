import { describe, expect, it } from "vitest";
import { PARTIAL_ADEQUACY } from "../../modules/recipient.ts";
import { gdprTransfers, recipientTransferOf, transferTo } from "./gdpr-transfer.ts";

describe("recipientTransferOf", () => {
  it("names the partial decision a transfer declaring its safeguard rests on", () => {
    for (const [country, { safeguard, ...decision }] of Object.entries(PARTIAL_ADEQUACY)) {
      expect(recipientTransferOf(country as keyof typeof PARTIAL_ADEQUACY, safeguard)).toEqual({
        safeguard,
        article: "45",
        regime: country,
        partialAdequacy: decision,
      });
    }
  });

  it("names none for another safeguard there", () => {
    expect(recipientTransferOf("US", "standard-contractual-clauses")).toEqual({
      safeguard: "standard-contractual-clauses",
      article: "46(2)(c)",
      regime: "US",
      partialAdequacy: null,
    });
  });

  it("rests on adequacy, with nothing declared, in a country a decision covers whole", () => {
    expect(recipientTransferOf("CH", undefined)).toEqual({
      safeguard: "adequacy",
      article: "45",
      regime: "CH",
      partialAdequacy: null,
    });
  });

  it("is no transfer in the European Economic Area", () => {
    expect(recipientTransferOf("FR", undefined)).toBeNull();
  });
});

describe("transferTo", () => {
  it("claims no ground where nothing is declared and no decision covers the whole regime", () => {
    for (const regime of ["US", "JP", "IN", "anywhere"] as const) {
      expect(transferTo(regime, undefined), regime).toBeNull();
    }
  });
});

describe("gdprTransfers.takesSafeguard", () => {
  it("takes none within the European Economic Area, nor where a decision covers the country whole", () => {
    expect((["FR", "RE", "NO", "CH", "BR"] as const).map(gdprTransfers.takesSafeguard)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it("takes one where a decision covers some recipients alone, and where there is none", () => {
    expect((["US", "CA", "JP", "KR", "IN"] as const).map(gdprTransfers.takesSafeguard)).toEqual([
      true,
      true,
      true,
      true,
      true,
    ]);
  });
});
