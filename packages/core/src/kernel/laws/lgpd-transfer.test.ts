import { describe, expect, it } from "vitest";
import {
  LGPD_ADEQUATE_COUNTRIES,
  LGPD_STORE_SAFEGUARDS,
  LGPD_TRANSFER_SAFEGUARDS,
} from "../../modules/lgpd-transfer.ts";
import { type CountryCode, EEA_COUNTRIES } from "../../modules/recipient.ts";
import { lgpdTransfers } from "./lgpd-transfer.ts";

const fail = (message: string): never => {
  throw new Error(message);
};

const sentTo = (country: string, safeguard?: string) =>
  lgpdTransfers.recipient({
    kind: "processor",
    country: country as CountryCode,
    safeguard,
    fail,
  }).transfer;

const refusal = (tell: () => unknown): string | null => {
  try {
    tell();
  } catch (error) {
    return (error as Error).message;
  }
  return null;
};

const OTHERS =
  '"brazilian-standard-clauses", "approved-specific-clauses", "binding-corporate-rules", "vital-interests", "specific-consent", "necessity"';

describe("a recipient under the LGPD", () => {
  it("is sent no transfer in Brazil, and takes no safeguard there", () => {
    expect(sentTo("BR")).toBeNull();
    expect(refusal(() => sentTo("BR", "necessity"))).toBe(
      "recipient.country BR is in Brazil, so it takes no safeguard: remove it",
    );
  });

  it("is told by its country on adequacy in the European Economic Area, and nowhere else", () => {
    expect([...LGPD_ADEQUATE_COUNTRIES].sort()).toEqual([...EEA_COUNTRIES].sort());
    for (const country of LGPD_ADEQUATE_COUNTRIES) {
      expect(sentTo(country), country).toEqual({
        safeguard: "adequacy",
        article: "33(I)",
        country,
        regime: "EEA",
        partialAdequacy: null,
      });
      expect(lgpdTransfers.takesSafeguard(country), country).toBe(false);
    }
    expect(refusal(() => sentTo("PT", "necessity"))).toBe(
      "an adequacy decision of the Brazilian data protection authority (ANPD) covers recipient.country PT whole, so it takes no safeguard: remove it",
    );
    for (const country of ["GB", "CH", "US", "AR"] as const) {
      expect(lgpdTransfers.takesSafeguard(country), country).toBe(true);
      expect(refusal(() => sentTo(country))).toBe(
        `recipient.country ${country} is outside Brazil and no adequacy decision of the Brazilian data protection authority (ANPD) covers it: declare the safeguard the transfer rests on, one of ${OTHERS}`,
      );
    }
  });

  it("refuses the European clauses and frameworks", () => {
    for (const word of ["standard-contractual-clauses", "data-privacy-framework"]) {
      expect(refusal(() => sentTo("US", word))).toContain(
        `recipient.safeguard is "${word}": declare the safeguard the transfer rests on, one of ${OTHERS}`,
      );
    }
  });

  it("names the article each safeguard rests on", () => {
    expect(LGPD_TRANSFER_SAFEGUARDS.map((word) => [word, sentTo("US", word)?.article])).toEqual([
      ["brazilian-standard-clauses", "33(II)(b)"],
      ["approved-specific-clauses", "33(II)(a)"],
      ["binding-corporate-rules", "33(II)(c)"],
      ["vital-interests", "33(IV)"],
      ["specific-consent", "33(VIII)"],
      ["necessity", "33(IX)"],
    ]);
  });
});

const told = (storage: string, location: string, safeguard?: string) =>
  lgpdTransfers.storeTransfer(
    { location: storage as "br" },
    { location: location as "br", safeguard },
  );

const placed = (storage: string, location: string, safeguard?: string) =>
  refusal(() =>
    lgpdTransfers.placement({
      path: "The forget ledger",
      storage: storage as "br",
      location: location as "br",
      safeguard,
      fix: (where) => `move it to ${where}`,
    }),
  );

describe("a store under the LGPD", () => {
  it("is told by its country, and as no transfer in Brazil or where the storage is", () => {
    const adequate = { safeguard: "adequacy", article: "33(I)", partialAdequacy: null };
    expect(told("br", "de")).toEqual({ ...adequate, country: "DE", regime: "EEA" });
    expect(told("fr", "de")).toEqual({ ...adequate, country: "DE", regime: "EEA" });
    expect(told("br", "eu")).toEqual({ ...adequate, country: null, regime: "EEA" });
    expect(told("us", "br")).toBeNull();
    expect(told("us", "us")).toBeNull();
    expect(told("br", "us", "brazilian-standard-clauses")).toEqual({
      safeguard: "brazilian-standard-clauses",
      article: "33(II)(b)",
      partialAdequacy: null,
      country: "US",
      regime: "US",
    });
  });

  it("rests on clauses or corporate rules, never on what allows one transfer", () => {
    expect(placed("br", "eu")).toBeNull();
    expect(placed("br", "us")).toContain("without a safeguard");
    for (const safeguard of LGPD_STORE_SAFEGUARDS) {
      expect(placed("br", "us", safeguard), safeguard).toBeNull();
    }
    for (const [safeguard, article] of [
      ["vital-interests", "33(IV)"],
      ["specific-consent", "33(VIII)"],
      ["necessity", "33(IX)"],
    ]) {
      expect(refusal(() => lgpdTransfers.storeSafeguard({ path: "The ledger", safeguard }))).toBe(
        `The ledger rests keeping its data abroad on "${safeguard}", which article ${article} allows for the transfers that need it alone, never for data kept there as long as the app runs: declare one of "brazilian-standard-clauses" (article 33(II)(b)), "approved-specific-clauses" (article 33(II)(a)), "binding-corporate-rules" (article 33(II)(c))`,
      );
    }
  });
});
