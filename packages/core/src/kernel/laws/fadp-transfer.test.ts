import { describe, expect, it } from "vitest";
import {
  FADP_ADEQUATE_COUNTRIES,
  FADP_PARTIAL_ADEQUACY,
  FADP_STORE_SAFEGUARDS,
  FADP_TRANSFER_SAFEGUARDS,
} from "../../modules/fadp-transfer.ts";
import { type CountryCode, EEA_COUNTRIES } from "../../modules/recipient.ts";
import { fadpTransfers } from "./fadp-transfer.ts";

const fail = (message: string): never => {
  throw new Error(message);
};

const sentTo = (country: string, safeguard?: string) =>
  fadpTransfers.recipient({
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
  '"treaty", "notified-clauses", "recognised-standard-clauses", "binding-corporate-rules", "code-of-conduct", "certification", "derogation"';

describe("a recipient under the FADP", () => {
  it("is sent no transfer in Switzerland, and takes no safeguard there", () => {
    expect(sentTo("CH")).toBeNull();
    expect(refusal(() => sentTo("CH", "treaty"))).toBe(
      "recipient.country CH is in Switzerland, so it takes no safeguard: remove it",
    );
  });

  it("is told by its country on adequacy, in the European Economic Area too", () => {
    expect(sentTo("FR")).toEqual({
      safeguard: "adequacy",
      article: "16(1)",
      country: "FR",
      regime: "EEA",
      partialAdequacy: null,
    });
    for (const country of FADP_ADEQUATE_COUNTRIES) {
      expect(sentTo(country), country).toMatchObject({ safeguard: "adequacy", country });
      expect(fadpTransfers.takesSafeguard(country), country).toBe(false);
    }
    for (const country of EEA_COUNTRIES) {
      expect(FADP_ADEQUATE_COUNTRIES, country).toContain(country);
    }
    expect(refusal(() => sentTo("GB", "treaty"))).toBe(
      "an adequacy decision of the Swiss Federal Council covers recipient.country GB whole, so it takes no safeguard: remove it",
    );
  });

  it("takes in the United States its own framework's word, and not the European one's", () => {
    const { safeguard, ...decision } = FADP_PARTIAL_ADEQUACY.US;
    expect(sentTo("US", safeguard)).toEqual({
      safeguard,
      article: "16(1)",
      country: "US",
      regime: "US",
      partialAdequacy: decision,
    });
    expect(refusal(() => sentTo("US", "data-privacy-framework"))).toBe(
      `recipient.country US has an adequacy decision, ${decision.decision}, for ${decision.covers} alone, and recipient.safeguard is "data-privacy-framework": once you verified the recipient is ${decision.condition}, declare safeguard: "swiss-us-data-privacy-framework", or the one the transfer rests on otherwise: one of ${OTHERS}`,
    );
  });

  it.each(["BR", "JP", "KR"])(
    "needs a safeguard in %s, which the European Union takes for adequate",
    (country) => {
      expect(refusal(() => sentTo(country))).toBe(
        `recipient.country ${country} is outside Switzerland and no adequacy decision of the Swiss Federal Council covers it: declare the safeguard the transfer rests on, one of ${OTHERS}`,
      );
    },
  );

  it("names the article each safeguard rests on", () => {
    const partial = Object.values(FADP_PARTIAL_ADEQUACY).map((each) => each.safeguard as string);
    const others = FADP_TRANSFER_SAFEGUARDS.filter((word) => !partial.includes(word));
    expect(others.map((word) => [word, sentTo("IN", word)?.article])).toEqual([
      ["treaty", "16(2)(a)"],
      ["notified-clauses", "16(2)(b)"],
      ["recognised-standard-clauses", "16(2)(d)"],
      ["binding-corporate-rules", "16(2)(e)"],
      ["code-of-conduct", "12 DPO"],
      ["certification", "12 DPO"],
      ["derogation", "17"],
    ]);
    expect(sentTo("CA", "pipeda")).toMatchObject({ article: "16(1)", country: "CA" });
  });
});

const told = (storage: string | undefined, location: string | undefined, safeguard?: string) =>
  fadpTransfers.storeTransfer(
    { location: storage as "ch" },
    { location: location as "ch", safeguard },
  );

describe("a store under the FADP", () => {
  it("is no transfer where the storage is, or in Switzerland", () => {
    for (const [storage, location] of [
      ["ch", "ch"],
      ["us", "ch"],
      ["eu", "ch"],
      ["de", "de"],
      ["eu", "eea"],
      ["us", "fedramp"],
      ["global", "global"],
      [undefined, "de"],
      ["de", undefined],
    ] as const) {
      expect(told(storage, location), `${storage} ${location}`).toBeNull();
    }
  });

  it("is told by its country, two of the European Economic Area being two", () => {
    const adequate = { safeguard: "adequacy", article: "16(1)", partialAdequacy: null };
    expect(told("ch", "de")).toEqual({ ...adequate, country: "DE", regime: "EEA" });
    expect(told("fr", "de")).toEqual({ ...adequate, country: "DE", regime: "EEA" });
    expect(told("eu", "de")).toEqual({ ...adequate, country: "DE", regime: "EEA" });
    expect(told("ch", "fedramp", "treaty")).toMatchObject({ country: "US", regime: "US" });
  });

  it("says no country of one kept in an area", () => {
    for (const area of ["eu", "eea"]) {
      expect(told("ch", area)).toMatchObject({ country: null, regime: "EEA" });
      expect(told("de", area)).toMatchObject({ country: null, regime: "EEA" });
    }
    expect(told("ch", "global", "treaty")).toMatchObject({ country: null, regime: "anywhere" });
  });

  it("takes no word of another law's from a former store", () => {
    expect(told("ch", "us", "standard-contractual-clauses")).toBeNull();
    expect(told("ch", "us", "derogation")).toBeNull();
  });

  it("asks no safeguard between two countries of the European Economic Area, and one elsewhere", () => {
    const placed = (storage: string, location: string, safeguard?: string) =>
      refusal(() =>
        fadpTransfers.placement({
          path: "The forget ledger",
          storage: storage as "ch",
          location: location as "ch",
          safeguard,
          fix: (where) => `move it to ${where}`,
        }),
      );
    expect(placed("fr", "de")).toBeNull();
    expect(placed("ch", "eu")).toBeNull();
    expect(placed("ch", "us")).toContain('declare safeguard: "swiss-us-data-privacy-framework"');
    for (const safeguard of FADP_STORE_SAFEGUARDS.filter((word) => word !== "pipeda")) {
      expect(placed("ch", "us", safeguard), safeguard).toBeNull();
    }
    expect(
      refusal(() => fadpTransfers.storeSafeguard({ path: "The ledger", safeguard: "derogation" })),
    ).toContain("article 17 allows for occasional transfers alone");
  });
});
