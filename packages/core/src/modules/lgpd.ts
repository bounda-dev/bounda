import type { LegalRegime } from "./data-location.ts";
import type { GdprWithholding } from "./gdpr.ts";
import type { LgpdStoreSafeguard } from "./lgpd-transfer.ts";
import { SPECIAL_CATEGORY_KINDS, type SpecialCategoryKind } from "./personal-data-kind.ts";
import type { CountryCode } from "./recipient.ts";

/**
 * The legal basis of processing a category of personal data under the Brazilian General Data
 * Protection Law (LGPD), as its article 7 names them: the person's `consent` (I); a
 * `legal-obligation` of Brazilian law (II); a `public-policy` the public administration carries out
 * (III); a study by a `research-body` (IV); a `contract` with the person (V); `legal-claims`,
 * exercising rights in judicial, administrative or arbitral proceedings (VI); `vital-interests`
 * (VII); `health-care`, by health professionals, health services or a health authority alone (VIII);
 * `legitimate-interests` (IX); and `credit-protection` (X). A category that holds sensitive personal
 * data has a `LgpdCondition` in its place.
 */
export type LgpdBasis =
  | "consent"
  | "legal-obligation"
  | "public-policy"
  | "research-body"
  | "contract"
  | "legal-claims"
  | "vital-interests"
  | "health-care"
  | "legitimate-interests"
  | "credit-protection";

/**
 * Every basis, in the order of article 7 of the LGPD.
 */
export const LGPD_BASES: readonly LgpdBasis[] = [
  "consent",
  "legal-obligation",
  "public-policy",
  "research-body",
  "contract",
  "legal-claims",
  "vital-interests",
  "health-care",
  "legitimate-interests",
  "credit-protection",
];

/**
 * What allows processing sensitive personal data under the LGPD, as its article 11 names it, in
 * place of a basis of article 7: the person's `explicit-consent`, specific and set apart from the
 * rest (I); or, without it, a `legal-obligation` of Brazilian law (II)(a), a `public-policy` the
 * public administration carries out (b), a study by a `research-body` (c), exercising rights in
 * proceedings, `legal-claims`, or under a contract with the person, `contract-rights` (d),
 * `vital-interests` (e), `health-care`, by health professionals, health services or a health
 * authority alone (f), or `authentication-fraud-prevention`, when identifying the person in an
 * electronic system (g).
 */
export type LgpdCondition =
  | "explicit-consent"
  | "legal-obligation"
  | "public-policy"
  | "research-body"
  | "legal-claims"
  | "contract-rights"
  | "vital-interests"
  | "health-care"
  | "authentication-fraud-prevention";

/**
 * Every condition, in the order of article 11 of the LGPD.
 */
export const LGPD_CONDITIONS: readonly LgpdCondition[] = [
  "explicit-consent",
  "legal-obligation",
  "public-policy",
  "research-body",
  "legal-claims",
  "contract-rights",
  "vital-interests",
  "health-care",
  "authentication-fraud-prevention",
];

/**
 * What a category declares under `lgpd` as its `special` when its `holds` names a kind of
 * `LgpdSensitiveKind`: the condition of article 11 it is processed on, in place of its basis.
 */
export interface LgpdSpecialData {
  readonly condition: LgpdCondition;
}

/**
 * What a category declares under `lgpd` as its `erasureExemption`, to be kept past a forgetting: a
 * study by a `research-body` (article 16(II)), for a category processed for research or statistics.
 * Never on consent.
 */
export type LgpdErasureExemption = "research-body";

/**
 * Every exemption a category may claim under `lgpd`.
 */
export const LGPD_ERASURE_EXEMPTIONS: readonly LgpdErasureExemption[] = ["research-body"];

/**
 * The kinds the LGPD calls sensitive personal data (article 5(II)): those of `SpecialCategoryKind`,
 * and `biometric-not-identifying`, since the law says biometric data without asking that it
 * identify.
 */
export type LgpdSensitiveKind = SpecialCategoryKind | "biometric-not-identifying";

/**
 * Every kind the LGPD calls sensitive.
 */
export const LGPD_SENSITIVE_KINDS: readonly LgpdSensitiveKind[] = [
  ...SPECIAL_CATEGORY_KINDS,
  "biometric-not-identifying",
];

// The words of the LGPD's that rest on a rule of Brazilian law, by the field that gives them.
export const LGPD_NORMS = {
  basis: ["legal-obligation", "public-policy"],
  special: ["legal-obligation", "public-policy"],
} as const;

/**
 * The sensitive personal data a category holds, as the LGPD deduces it from its `holds`, with the
 * condition it is processed on and the article that names it.
 */
export interface LgpdSensitiveData {
  readonly kinds: readonly [LgpdSensitiveKind, ...LgpdSensitiveKind[]];
  readonly condition: LgpdCondition;
  readonly article: string;
}

/**
 * What keeps a category past a forgetting under the LGPD, with the article it rests on: its basis or
 * its condition, or the exemption it claims. Article 16 names `legal-obligation` and
 * `research-body`; `legal-claims` and `public-policy` rest on the article that allows the
 * processing, which a forgetting does not end.
 */
export interface LgpdExportedErasureExemption {
  readonly exemption: "legal-obligation" | "research-body" | "legal-claims" | "public-policy";
  readonly article: string;
}

/**
 * What the LGPD says of a category of personal data, as `bounda.personal-data.ts` declares it.
 */
export interface LgpdCategory {
  /**
   * Its basis of article 7; `null` for one that holds sensitive personal data, whose condition
   * stands in for it, and for the default category, which declares none.
   */
  readonly basis: LgpdBasis | null;
  /**
   * The sensitive personal data it holds and their condition of article 11; `null` for none, and for
   * the default category, whose data nobody named.
   */
  readonly sensitive: LgpdSensitiveData | null;
  /**
   * What keeps it past a forgetting; none when erasure reaches it.
   */
  readonly erasureExemptions: readonly LgpdExportedErasureExemption[];
}

/**
 * What the LGPD says of an automated decision: no ground, since it asks for none.
 */
export interface LgpdAutomatedDecision {
  readonly ground: null;
}

/**
 * What the LGPD says of a category a recipient was disclosed, or may receive: its basis, or the
 * condition that stands in for it where it holds sensitive personal data. Both `null` for the
 * default category or one the app no longer has.
 */
export interface LgpdRecipientCategory {
  readonly basis: LgpdBasis | null;
  readonly condition: LgpdCondition | null;
}

/**
 * What allows, under article 33 of the LGPD, keeping a store in another place than `storage`'s,
 * with the article it rests on.
 */
export interface LgpdStoreTransfer {
  /**
   * The safeguard the store declares, or `adequacy` in a country of `LGPD_ADEQUATE_COUNTRIES`.
   */
  readonly safeguard: "adequacy" | LgpdStoreSafeguard;
  readonly article: string;
  /**
   * The country the store is in; `null` for one kept in an area, such as `"eu"`, whose location does
   * not say which country the data goes to: publishing it is the app's.
   */
  readonly country: CountryCode | null;
  /**
   * The legal regime the store is under, as `regimeOf` names its location.
   */
  readonly regime: LegalRegime;
  /**
   * Always `null`: Brazil has no adequacy decision for some recipients of a country alone.
   */
  readonly partialAdequacy: null;
}

/**
 * What the LGPD says of where a store keeps data: the transfer keeping it there is; `null` when it is
 * kept where `storage` is, or in Brazil. Two countries of the European Economic Area are two places.
 */
export interface LgpdStore {
  readonly transfer: LgpdStoreTransfer | null;
}

/**
 * A right of the person over their data under the LGPD: `confirmation` that it is processed (article
 * 18(I)), `access` (18(II)), `rectification` (18(III)), `anonymisation-blocking-or-erasure` of what
 * is unnecessary, excessive or processed against the law (18(IV)), `portability` to another provider
 * (18(V)), `erasure` of what is processed with their consent (18(VI)), `disclosure-information`,
 * whom it was shared with (18(VII)), `withdraw-consent` (18(IX)), `objection` to a processing without
 * their consent that breaks the law (18, §2), an `electronic-copy` of all that is processed on
 * consent or a contract (19, §3), a `decision-review` of what was decided by automated means alone,
 * not necessarily by a person (20), a `complaint` to the national authority, the ANPD (18, §1), and a
 * `complaint-to-consumer-body` (18, §8).
 */
export type LgpdPersonalDataRight =
  | "confirmation"
  | "access"
  | "rectification"
  | "anonymisation-blocking-or-erasure"
  | "portability"
  | "erasure"
  | "disclosure-information"
  | "withdraw-consent"
  | "objection"
  | "electronic-copy"
  | "decision-review"
  | "complaint"
  | "complaint-to-consumer-body";

/**
 * A right the person has under the LGPD, with the categories it reaches; `null` for every one of
 * their data.
 */
export interface LgpdExportedRight {
  readonly right: LgpdPersonalDataRight;
  /**
   * The article of the LGPD that gives it, by its number, as `18(VI)` or `18, §2`.
   */
  readonly article: string;
  readonly categories: readonly string[] | null;
}

/**
 * What the LGPD says of a person's export as a whole: their rights, each with the categories it
 * reaches, and the article behind each reason a record's `withheld` may name.
 */
export interface LgpdExport {
  readonly rights: readonly LgpdExportedRight[];
  readonly withheld: readonly GdprWithholding[];
}

/**
 * What the LGPD says of the record of processing operations as a whole: the article that asks for
 * it, and the one behind each reason an export holds a value back for.
 */
export interface LgpdRecord {
  readonly article: string;
  readonly withheld: readonly GdprWithholding[];
}
