import type { LegalRegime } from "./data-location.ts";
import { PARTIAL_ADEQUACY, type RecipientKind } from "./recipient.ts";

/**
 * The countries the United Kingdom takes for adequate as a whole, as of December 2026, by their ISO
 * 3166-1 alpha-2 code: those of the European Economic Area and the others paragraph 5 of Schedule 21
 * to the Data Protection Act 2018 names. A transfer there takes no safeguard under the UK GDPR.
 * Those it takes for adequate for some recipients alone are in `UK_PARTIAL_ADEQUACY`.
 */
export const UK_ADEQUATE_COUNTRIES = [
  "AT",
  "AX",
  "BE",
  "BG",
  "CY",
  "CZ",
  "DE",
  "DK",
  "EE",
  "ES",
  "FI",
  "FR",
  "GF",
  "GP",
  "GR",
  "HR",
  "HU",
  "IE",
  "IS",
  "IT",
  "LI",
  "LT",
  "LU",
  "LV",
  "MF",
  "MQ",
  "MT",
  "NL",
  "NO",
  "PL",
  "PT",
  "RE",
  "RO",
  "SE",
  "SI",
  "SK",
  "YT",
  "AD",
  "AR",
  "CH",
  "FO",
  "GG",
  "GI",
  "IL",
  "IM",
  "JE",
  "NZ",
  "UY",
] as const;

/**
 * A country the United Kingdom takes for adequate as a whole.
 */
export type UkAdequateCountry = (typeof UK_ADEQUATE_COUNTRIES)[number];

/**
 * An adequacy decision of the United Kingdom that covers some recipients in its country alone, as a
 * transfer resting on it is told of.
 */
export interface UkPartialAdequacy {
  /**
   * The regulations, or the European decision the United Kingdom kept.
   */
  readonly decision: string;
  /**
   * Whom it covers.
   */
  readonly covers: string;
  /**
   * What the recipient, or the provider that keeps a store, must be for a transfer to rest on it,
   * which you verify before it does and as long as it does.
   */
  readonly condition: string;
}

/**
 * A partial adequacy decision as `UK_PARTIAL_ADEQUACY` gives it, with the `safeguard` that names it.
 */
export interface UkPartialAdequacyDecision<Safeguard extends string = string>
  extends UkPartialAdequacy {
  /**
   * What a recipient or a store resting on it declares as its `safeguard` under `uk-gdpr`.
   */
  readonly safeguard: Safeguard;
}

/**
 * The adequacy decisions of the United Kingdom that cover some recipients in their country alone, by
 * its ISO 3166-1 alpha-2 code, as of December 2026. The one for the United States is another than
 * the European Union's, and so is its word: a company on the Data Privacy Framework List is covered
 * only when it is in the list's UK Extension too.
 */
export const UK_PARTIAL_ADEQUACY: {
  readonly CA: UkPartialAdequacyDecision<"pipeda">;
  readonly JP: UkPartialAdequacyDecision<"appi">;
  readonly KR: UkPartialAdequacyDecision<"pipa">;
  readonly US: UkPartialAdequacyDecision<"uk-us-data-bridge">;
} = {
  CA: {
    safeguard: "pipeda",
    decision:
      "Commission Decision 2002/2/EC, kept by paragraph 5 of Schedule 21 to the Data Protection Act 2018",
    covers: PARTIAL_ADEQUACY.CA.covers,
    condition: PARTIAL_ADEQUACY.CA.condition,
  },
  JP: {
    safeguard: "appi",
    decision:
      "Commission Implementing Decision (EU) 2019/419, kept by paragraph 5 of Schedule 21 to the Data Protection Act 2018",
    covers: PARTIAL_ADEQUACY.JP.covers,
    condition: PARTIAL_ADEQUACY.JP.condition,
  },
  KR: {
    safeguard: "pipa",
    decision: "the Data Protection (Adequacy) (Republic of Korea) Regulations 2022 (SI 2022/1213)",
    covers: "persons subject to the Personal Information Protection Act (PIPA)",
    condition: "subject to PIPA",
  },
  US: {
    safeguard: "uk-us-data-bridge",
    decision:
      "the Data Protection (Adequacy) (United States of America) Regulations 2023 (SI 2023/1028)",
    covers:
      "organisations on the Data Privacy Framework List of the US Department of Commerce that take part in its UK Extension",
    condition:
      "on the Data Privacy Framework List, shown there as taking part in the UK Extension to the EU-US Data Privacy Framework, and bound by its principles for the data transferred",
  },
};

/**
 * A country the United Kingdom takes for adequate for some recipients alone, a key of
 * `UK_PARTIAL_ADEQUACY`.
 */
export type UkPartiallyAdequateCountry = keyof typeof UK_PARTIAL_ADEQUACY;

/**
 * The `safeguard` that a transfer to `Country` declares under `uk-gdpr` to rest on its partial
 * adequacy decision; every country's when `Country` is left out.
 */
export type UkPartialSafeguard<
  Country extends UkPartiallyAdequateCountry = UkPartiallyAdequateCountry,
> = (typeof UK_PARTIAL_ADEQUACY)[Country]["safeguard"];

/**
 * What a transfer out of the United Kingdom rests on under chapter V of the UK GDPR when no adequacy
 * decision covers the whole country: a partial one, by the name `UK_PARTIAL_ADEQUACY` gives it; the
 * International Data Transfer Agreement (`idta`) or the `addendum` to the European standard
 * contractual clauses, which alone are no safeguard under it (article 46(2)(d));
 * `binding-corporate-rules` (47); an approved `code-of-conduct` (46(2)(e)); a `certification`
 * (46(2)(f)); or, for an occasional transfer alone, a `derogation` (49).
 */
export type UkTransferSafeguard =
  | UkPartialSafeguard
  | "idta"
  | "addendum"
  | "binding-corporate-rules"
  | "code-of-conduct"
  | "certification"
  | "derogation";

/**
 * Every safeguard a declaration may write under `uk-gdpr`, in the order of chapter V.
 */
export const UK_TRANSFER_SAFEGUARDS: readonly UkTransferSafeguard[] = [
  "uk-us-data-bridge",
  "pipeda",
  "appi",
  "pipa",
  "idta",
  "addendum",
  "binding-corporate-rules",
  "code-of-conduct",
  "certification",
  "derogation",
];

/**
 * What allows a store to keep data under another legal regime than `storage`'s under `uk-gdpr`: any
 * safeguard but a `derogation`, which covers occasional transfers alone.
 */
export type UkStoreSafeguard = Exclude<UkTransferSafeguard, "derogation">;

/**
 * Every safeguard a store may declare under `uk-gdpr`, in the order of chapter V.
 */
export const UK_STORE_SAFEGUARDS: readonly UkStoreSafeguard[] = UK_TRANSFER_SAFEGUARDS.filter(
  (safeguard) => safeguard !== "derogation",
);

/**
 * The article of the UK GDPR each safeguard rests on, and that of `adequacy`, which a transfer to a
 * country of `UK_ADEQUATE_COUNTRIES` rests on with nothing declared.
 */
export const UK_TRANSFER_ARTICLES: Readonly<Record<"adequacy" | UkTransferSafeguard, string>> = {
  adequacy: "45A",
  "uk-us-data-bridge": "45A",
  pipeda: "45A",
  appi: "45A",
  pipa: "45A",
  idta: "46(2)(d)",
  addendum: "46(2)(d)",
  "binding-corporate-rules": "47",
  "code-of-conduct": "46(2)(e)",
  certification: "46(2)(f)",
  derogation: "49",
};

/**
 * A transfer of personal data to a recipient outside the United Kingdom: what it rests on, the
 * safeguard declared, or `adequacy` for a country of `UK_ADEQUATE_COUNTRIES`, the article of the UK
 * GDPR that rests on, and the legal regime the data goes to, as `regimeOf` names the recipient's
 * country.
 */
export interface UkRecipientTransfer {
  readonly safeguard: "adequacy" | UkTransferSafeguard;
  readonly article: string;
  readonly regime: LegalRegime;
  /**
   * The partial adequacy decision the transfer rests on, whose `condition` you verify of the
   * recipient; `null` unless the safeguard is the one of `UK_PARTIAL_ADEQUACY` for its country.
   */
  readonly partialAdequacy: UkPartialAdequacy | null;
}

/**
 * What the UK GDPR says of a recipient: who it is to the controller, and the transfer sending it
 * data is when its country is not the United Kingdom, `null` when it is.
 */
export interface UkGdprRecipient {
  readonly kind: RecipientKind;
  readonly transfer: UkRecipientTransfer | null;
}
