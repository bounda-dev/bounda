import type { LegalRegime } from "./data-location.ts";
import type { CountryCode, RecipientKind } from "./recipient.ts";

/**
 * The countries Brazil takes for adequate, as of December 2026, by their ISO 3166-1 alpha-2 code:
 * those of the European Economic Area, by Resolution CD/ANPD 32/2026. A transfer there takes no
 * safeguard under the Brazilian General Data Protection Law (LGPD). No other country is, nor is any
 * for some recipients alone.
 */
export const LGPD_ADEQUATE_COUNTRIES = [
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
] as const;

/**
 * A country Brazil takes for adequate.
 */
export type LgpdAdequateCountry = (typeof LGPD_ADEQUATE_COUNTRIES)[number];

/**
 * What a transfer out of Brazil rests on under article 33 of the LGPD when no adequacy decision
 * covers the country: `brazilian-standard-clauses`, those of annex II to Resolution CD/ANPD 19/2024
 * with no word changed (33(II)(b)); `approved-specific-clauses` (33(II)(a)) or
 * `binding-corporate-rules` (33(II)(c)), which the national authority, the ANPD, approved; or, for a
 * recipient alone and never for a store, `vital-interests` (33(IV)), the person's `specific-consent`
 * to the transfer (33(VIII)), or `necessity`, for a legal obligation, a contract with the person or
 * legal claims (33(IX)). The European standard contractual clauses are none of them.
 */
export type LgpdTransferSafeguard =
  | "brazilian-standard-clauses"
  | "approved-specific-clauses"
  | "binding-corporate-rules"
  | "vital-interests"
  | "specific-consent"
  | "necessity";

/**
 * Every safeguard a declaration may write under `lgpd`, the standard clauses first, then in the
 * order of article 33.
 */
export const LGPD_TRANSFER_SAFEGUARDS: readonly LgpdTransferSafeguard[] = [
  "brazilian-standard-clauses",
  "approved-specific-clauses",
  "binding-corporate-rules",
  "vital-interests",
  "specific-consent",
  "necessity",
];

/**
 * What allows a store to keep data under another legal regime than `storage`'s under `lgpd`: clauses
 * or corporate rules, which bind whoever keeps it for as long as it does.
 */
export type LgpdStoreSafeguard = Exclude<
  LgpdTransferSafeguard,
  "vital-interests" | "specific-consent" | "necessity"
>;

/**
 * Every safeguard a store may declare under `lgpd`, in the order of `LGPD_TRANSFER_SAFEGUARDS`.
 */
export const LGPD_STORE_SAFEGUARDS: readonly LgpdStoreSafeguard[] = [
  "brazilian-standard-clauses",
  "approved-specific-clauses",
  "binding-corporate-rules",
];

/**
 * The article of the LGPD each safeguard rests on, and that of `adequacy`, which a transfer to a
 * country of `LGPD_ADEQUATE_COUNTRIES` rests on with nothing declared.
 */
export const LGPD_TRANSFER_ARTICLES: Readonly<Record<"adequacy" | LgpdTransferSafeguard, string>> =
  {
    adequacy: "33(I)",
    "brazilian-standard-clauses": "33(II)(b)",
    "approved-specific-clauses": "33(II)(a)",
    "binding-corporate-rules": "33(II)(c)",
    "vital-interests": "33(IV)",
    "specific-consent": "33(VIII)",
    necessity: "33(IX)",
  };

/**
 * A transfer of personal data to a recipient outside Brazil: what it rests on, the safeguard
 * declared, or `adequacy` for a country of `LGPD_ADEQUATE_COUNTRIES`, and the article that rests on.
 */
export interface LgpdRecipientTransfer {
  readonly safeguard: "adequacy" | LgpdTransferSafeguard;
  readonly article: string;
  /**
   * The country the data goes to, which the controller publishes whatever it is, one in the European
   * Economic Area included (Resolution CD/ANPD 19/2024, article 17, §2).
   */
  readonly country: CountryCode;
  /**
   * The legal regime the data goes to, as `regimeOf` names the recipient's country.
   */
  readonly regime: LegalRegime;
  /**
   * Always `null`: Brazil has no adequacy decision for some recipients of a country alone.
   */
  readonly partialAdequacy: null;
}

/**
 * What the LGPD says of a recipient: who it is to the controller, and the transfer sending it data
 * is when its country is not Brazil, `null` when it is.
 */
export interface LgpdRecipient {
  readonly kind: RecipientKind;
  readonly transfer: LgpdRecipientTransfer | null;
}
