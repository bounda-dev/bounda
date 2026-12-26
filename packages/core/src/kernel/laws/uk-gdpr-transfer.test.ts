import { describe, expect, it } from "vitest";
import { ConfigurationError } from "../../contracts/errors.ts";
import { type CountryCode, EEA_COUNTRIES } from "../../modules/recipient.ts";
import {
  UK_ADEQUATE_COUNTRIES,
  UK_PARTIAL_ADEQUACY,
  UK_STORE_SAFEGUARDS,
  UK_TRANSFER_SAFEGUARDS,
} from "../../modules/uk-transfer.ts";
import { ukTransfers } from "./uk-gdpr-transfer.ts";

const fail = (message: string): never => {
  throw new Error(message);
};

const sentTo = (country: string, safeguard?: string) =>
  ukTransfers.recipient({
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
  '"idta", "addendum", "binding-corporate-rules", "code-of-conduct", "certification", "derogation"';

describe("a recipient under the UK GDPR", () => {
  it("is sent no transfer in the United Kingdom, and takes no safeguard there", () => {
    expect(sentTo("GB")).toBeNull();
    expect(refusal(() => sentTo("GB", "idta"))).toBe(
      "recipient.country GB is in the United Kingdom, so it takes no safeguard: remove it",
    );
  });

  it("is sent one on adequacy in the European Economic Area and in each country it takes for adequate", () => {
    expect(sentTo("FR")).toEqual({
      safeguard: "adequacy",
      article: "45A",
      regime: "EEA",
      partialAdequacy: null,
    });
    for (const country of UK_ADEQUATE_COUNTRIES) {
      expect(sentTo(country), country).toMatchObject({ safeguard: "adequacy", article: "45A" });
      expect(ukTransfers.takesSafeguard(country), country).toBe(false);
    }
    for (const country of EEA_COUNTRIES) {
      expect(UK_ADEQUATE_COUNTRIES, country).toContain(country);
    }
    expect(refusal(() => sentTo("CH", "idta"))).toBe(
      "an adequacy decision of the United Kingdom covers recipient.country CH whole, so it takes no safeguard: remove it",
    );
  });

  it("takes in the United States its own decision's word, and not the European one's", () => {
    const { safeguard, ...decision } = UK_PARTIAL_ADEQUACY.US;
    expect(sentTo("US", "uk-us-data-bridge")).toEqual({
      safeguard,
      article: "45A",
      regime: "US",
      partialAdequacy: decision,
    });
    const refused = (written: string) =>
      `recipient.country US has an adequacy decision, ${decision.decision}, for ${decision.covers} alone${written}: once you verified the recipient is ${decision.condition}, declare safeguard: "uk-us-data-bridge", or the one the transfer rests on otherwise: one of ${OTHERS}`;
    expect(refusal(() => sentTo("US"))).toBe(refused(""));
    expect(refusal(() => sentTo("US", "data-privacy-framework"))).toBe(
      refused(', and recipient.safeguard is "data-privacy-framework"'),
    );
  });

  it("needs a safeguard elsewhere, Brazil included, which the European clauses alone are not", () => {
    const refused = (country: string, written = "") =>
      `recipient.country ${country} is outside the United Kingdom and no adequacy decision of the United Kingdom covers it${written}: declare the safeguard the transfer rests on, one of ${OTHERS}`;
    expect(refusal(() => sentTo("BR"))).toBe(refused("BR"));
    expect(refusal(() => sentTo("IN", "standard-contractual-clauses"))).toBe(
      refused("IN", ', and recipient.safeguard is "standard-contractual-clauses"'),
    );
    expect(refusal(() => sentTo("IN", "pipeda"))).toBe(
      refused("IN", ', and recipient.safeguard is "pipeda"'),
    );
  });

  it("names the article each safeguard rests on", () => {
    const partial = Object.values(UK_PARTIAL_ADEQUACY).map(({ safeguard }) => safeguard as string);
    const others = UK_TRANSFER_SAFEGUARDS.filter((word) => !partial.includes(word));
    expect(others.map((word) => [word, sentTo("IN", word)?.article])).toEqual([
      ["idta", "46(2)(d)"],
      ["addendum", "46(2)(d)"],
      ["binding-corporate-rules", "47"],
      ["code-of-conduct", "46(2)(e)"],
      ["certification", "46(2)(f)"],
      ["derogation", "49"],
    ]);
  });
});

const placed = (storage: string, location: string, safeguard?: string) =>
  refusal(() =>
    ukTransfers.placement({
      path: "The forget ledger",
      storage: storage as "gb",
      location: location as "gb",
      safeguard,
      fix: (where) => `move it to ${where}`,
    }),
  );

describe("a store under the UK GDPR", () => {
  it("is kept where the storage is, in the United Kingdom or where it is adequate, with no safeguard", () => {
    for (const [storage, location] of [
      ["gb", "gb"],
      ["us", "us"],
      ["us", "gb"],
      ["gb", "eu"],
      ["gb", "ch"],
    ] as const) {
      expect(placed(storage, location), `${storage} ${location}`).toBeNull();
      expect(placed(storage, location, "idta"), `${storage} ${location}`).toContain(
        "remove its safeguard",
      );
    }
    expect(placed("gb", "eu", "idta")).toBe(
      'The forget ledger keeps its data in "eu" under a safeguard, and an adequacy decision of the United Kingdom covers the European Economic Area whole: remove its safeguard',
    );
    expect(placed("us", "gb", "idta")).toBe(
      'The forget ledger keeps its data in "gb" under a safeguard, in the United Kingdom, so keeping it there is no transfer out of it: remove its safeguard',
    );
  });

  it("needs a safeguard of its own anywhere else", () => {
    const others =
      '"idta" (article 46(2)(d)), "addendum" (article 46(2)(d)), "binding-corporate-rules" (article 47), "code-of-conduct" (article 46(2)(e)), "certification" (article 46(2)(f))';
    expect(placed("gb", "in")).toBe(
      `The forget ledger keeps its data in "in" without a safeguard, storage keeps the app's in "gb", in the United Kingdom, and no adequacy decision of the United Kingdom covers data kept in the country IN: declare its safeguard beside its location, one of ${others}, or keep it where the storage is and move it to gb`,
    );
    const { decision, covers, condition } = UK_PARTIAL_ADEQUACY.US;
    expect(placed("gb", "us")).toBe(
      `The forget ledger keeps its data in "us" without a safeguard, storage keeps the app's in "gb", in the United Kingdom, and the adequacy decision for data kept in the country US, ${decision}, is for ${covers} alone: once you verified the provider keeping it is ${condition}, declare safeguard: "uk-us-data-bridge" beside its location, or declare one of ${others}, or keep it where the storage is and move it to gb`,
    );
    expect(placed("gb", "us", "pipeda")).toContain(
      'under the safeguard "pipeda", which names the adequacy decision of another country',
    );
    expect(placed("gb", "us", "uk-us-data-bridge")).toBeNull();
    expect(placed("gb", "us", "addendum")).toBeNull();
    expect(ukTransfers.keepsUnderSafeguard("gb", "us")).toBe(true);
    expect(ukTransfers.keepsUnderSafeguard("gb", "eu")).toBe(false);
  });

  it("refuses a word that is no safeguard of a store", () => {
    const refused = (safeguard: string) =>
      refusal(() => ukTransfers.storeSafeguard({ path: "The forget ledger", safeguard }));
    for (const safeguard of UK_STORE_SAFEGUARDS) expect(refused(safeguard)).toBeNull();
    expect(refused("derogation")).toContain("article 49 allows for occasional transfers alone");
    expect(refused("adequacy")).toBe(
      'The forget ledger declares the safeguard "adequacy", which its location says: remove it where an adequacy decision covers the whole country, and where one covers some recipients alone, declare the safeguard that names it, one of "uk-us-data-bridge" (article 45A), "pipeda" (article 45A), "appi" (article 45A), "pipa" (article 45A)',
    );
    expect(refused("standard-contractual-clauses")).toContain(
      'declares the safeguard "standard-contractual-clauses", which is none of "uk-us-data-bridge" (article 45A)',
    );
    expect(() =>
      ukTransfers.storeSafeguard({ path: "The forget ledger", safeguard: "whim" }),
    ).toThrow(ConfigurationError);
  });

  it("is told as the transfer keeping it there is", () => {
    const told = (storage: string, location: string, safeguard?: string) =>
      ukTransfers.storeTransfer(
        { location: storage as "gb" },
        { location: location as "gb", safeguard },
      );
    expect(told("gb", "gb")).toBeNull();
    expect(told("us", "gb")).toBeNull();
    expect(told("gb", "eu")).toEqual({
      safeguard: "adequacy",
      article: "45A",
      regime: "EEA",
      partialAdequacy: null,
    });
    // A former store's declaration nothing checks: a word of another law's allows nothing here.
    expect(told("gb", "us", "standard-contractual-clauses")).toBeNull();
    expect(told("gb", "eu", "standard-contractual-clauses")).toMatchObject({ article: "45A" });
    expect(told("gb", "us", "idta")).toEqual({
      safeguard: "idta",
      article: "46(2)(d)",
      regime: "US",
      partialAdequacy: null,
    });
  });
});
