import type { LegalRegime } from "./data-location.ts";
import type { CountryCode, RecipientKind } from "./recipient.ts";

/**
 * The countries annex 1 to the Swiss Data Protection Ordinance takes for adequate as a whole, as of
 * December 2026, by their ISO 3166-1 alpha-2 code: those of the European Economic Area and the
 * others it names without a condition. A transfer there takes no safeguard under the Swiss Data
 * Protection Act. Those it takes for adequate for some recipients alone are in
 * `FADP_PARTIAL_ADEQUACY`.
 */
export const FADP_ADEQUATE_COUNTRIES = [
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
  "GB",
  "AD",
  "AR",
  "FO",
  "GG",
  "GI",
  "IL",
  "IM",
  "JE",
  "MC",
  "NZ",
  "UY",
] as const;

/**
 * A country Switzerland takes for adequate as a whole.
 */
export type FadpAdequateCountry = (typeof FADP_ADEQUATE_COUNTRIES)[number];

/**
 * An adequacy decision of the Swiss Federal Council that covers some recipients in its country
 * alone, as a transfer resting on it is told of.
 */
export interface FadpPartialAdequacy {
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
 * A partial adequacy decision as `FADP_PARTIAL_ADEQUACY` gives it, with the `safeguard` that names
 * it.
 */
export interface FadpPartialAdequacyDecision<Safeguard extends string = string>
  extends FadpPartialAdequacy {
  /**
   * What a recipient or a store resting on it declares as its `safeguard` under `fadp`.
   */
  readonly safeguard: Safeguard;
}

/**
 * The adequacy decisions of Switzerland that cover some recipients in their country alone, by its
 * ISO 3166-1 alpha-2 code, as of December 2026. The one for the United States is another than the
 * European Union's, and so is its word: a company is covered only when it is certified in the
 * Swiss-US framework too.
 */
export const FADP_PARTIAL_ADEQUACY: {
  readonly CA: FadpPartialAdequacyDecision<"pipeda">;
  readonly US: FadpPartialAdequacyDecision<"swiss-us-data-privacy-framework">;
} = {
  CA: {
    safeguard: "pipeda",
    decision: "the entry for Canada in annex 1 to the Data Protection Ordinance",
    covers:
      "recipients subject to the Personal Information Protection and Electronic Documents Act (PIPEDA) or to an act of a province that largely corresponds to it",
    condition: "subject to PIPEDA, or to such an act of a province, for the data transferred",
  },
  US: {
    safeguard: "swiss-us-data-privacy-framework",
    decision: "the entry for the United States in annex 1 to the Data Protection Ordinance",
    covers: "organisations certified under the Swiss-US Data Privacy Framework",
    condition:
      "on the Data Privacy Framework List, shown there as taking part in the Swiss-US Data Privacy Framework, and bound by its principles for the data transferred",
  },
};

/**
 * A country Switzerland takes for adequate for some recipients alone, a key of
 * `FADP_PARTIAL_ADEQUACY`.
 */
export type FadpPartiallyAdequateCountry = keyof typeof FADP_PARTIAL_ADEQUACY;

/**
 * The `safeguard` that a transfer to `Country` declares under `fadp` to rest on its partial
 * adequacy decision; every country's when `Country` is left out.
 */
export type FadpPartialSafeguard<
  Country extends FadpPartiallyAdequateCountry = FadpPartiallyAdequateCountry,
> = (typeof FADP_PARTIAL_ADEQUACY)[Country]["safeguard"];

/**
 * What a transfer out of Switzerland rests on under articles 16 and 17 of the Swiss Data Protection
 * Act when no adequacy decision covers the whole country: a partial one, by the name
 * `FADP_PARTIAL_ADEQUACY` gives it; a `treaty` (16(2)(a)); `notified-clauses`, those of a contract
 * the Federal Data Protection and Information Commissioner (FDPIC) was told of first (16(2)(b));
 * `recognised-standard-clauses`, those the FDPIC approved, issued or recognised (16(2)(d)), the
 * European standard contractual clauses only with the adaptations for Switzerland it asks for;
 * `binding-corporate-rules` (16(2)(e)); a `code-of-conduct` or a `certification` (article 12 of the
 * Data Protection Ordinance); or, for an occasional transfer alone, a `derogation` (17).
 */
export type FadpTransferSafeguard =
  | FadpPartialSafeguard
  | "treaty"
  | "notified-clauses"
  | "recognised-standard-clauses"
  | "binding-corporate-rules"
  | "code-of-conduct"
  | "certification"
  | "derogation";

/**
 * Every safeguard a declaration may write under `fadp`, in the order of articles 16 and 17.
 */
export const FADP_TRANSFER_SAFEGUARDS: readonly FadpTransferSafeguard[] = [
  "swiss-us-data-privacy-framework",
  "pipeda",
  "treaty",
  "notified-clauses",
  "recognised-standard-clauses",
  "binding-corporate-rules",
  "code-of-conduct",
  "certification",
  "derogation",
];

/**
 * What allows a store to keep data under another legal regime than `storage`'s under `fadp`: any
 * safeguard but a `derogation`, which covers occasional transfers alone.
 */
export type FadpStoreSafeguard = Exclude<FadpTransferSafeguard, "derogation">;

/**
 * Every safeguard a store may declare under `fadp`, in the order of articles 16 and 17.
 */
export const FADP_STORE_SAFEGUARDS: readonly FadpStoreSafeguard[] = FADP_TRANSFER_SAFEGUARDS.filter(
  (safeguard) => safeguard !== "derogation",
);

/**
 * The article of the Swiss Data Protection Act each safeguard rests on, or of its Ordinance, as
 * `12 DPO`, and that of `adequacy`, which a transfer to a country of `FADP_ADEQUATE_COUNTRIES` rests
 * on with nothing declared.
 */
export const FADP_TRANSFER_ARTICLES: Readonly<Record<"adequacy" | FadpTransferSafeguard, string>> =
  {
    adequacy: "16(1)",
    "swiss-us-data-privacy-framework": "16(1)",
    pipeda: "16(1)",
    treaty: "16(2)(a)",
    "notified-clauses": "16(2)(b)",
    "recognised-standard-clauses": "16(2)(d)",
    "binding-corporate-rules": "16(2)(e)",
    "code-of-conduct": "12 DPO",
    certification: "12 DPO",
    derogation: "17",
  };

/**
 * A transfer of personal data to a recipient outside Switzerland: what it rests on, the safeguard
 * declared, or `adequacy` for a country of `FADP_ADEQUATE_COUNTRIES`, and the article that rests on.
 */
export interface FadpRecipientTransfer {
  readonly safeguard: "adequacy" | FadpTransferSafeguard;
  /**
   * The article of the Swiss Data Protection Act, or of its Ordinance, as `12 DPO`.
   */
  readonly article: string;
  /**
   * The country the data goes to, which the person and the record are told whatever it is, one in
   * the European Economic Area included (articles 12(2)(g) and 19(4)).
   */
  readonly country: CountryCode;
  /**
   * The legal regime the data goes to, as `regimeOf` names the recipient's country.
   */
  readonly regime: LegalRegime;
  /**
   * The partial adequacy decision the transfer rests on, whose `condition` you verify of the
   * recipient; `null` unless the safeguard is the one of `FADP_PARTIAL_ADEQUACY` for its country.
   */
  readonly partialAdequacy: FadpPartialAdequacy | null;
}

/**
 * What the Swiss Data Protection Act says of a recipient: who it is to the controller, and the
 * transfer sending it data is when its country is not Switzerland, `null` when it is.
 */
export interface FadpRecipient {
  readonly kind: RecipientKind;
  readonly transfer: FadpRecipientTransfer | null;
}
