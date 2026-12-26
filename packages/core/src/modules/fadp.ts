import type { LegalRegime } from "./data-location.ts";
import type { FadpPartialAdequacy, FadpStoreSafeguard } from "./fadp-transfer.ts";
import type { GdprWithholding } from "./gdpr.ts";
import { type PersonalDataKind, SPECIAL_CATEGORY_KINDS } from "./personal-data-kind.ts";
import type { CountryCode } from "./recipient.ts";

/**
 * What justifies processing a category of personal data under the Swiss Federal Act on Data
 * Protection (FADP), as its article 31 names it: the person's `consent`, a `legal-obligation` of
 * Swiss law, an overriding interest, that of the person (`vital-interests`) or another's
 * (`legitimate-interests`), or a `contract` with the person. The act asks for one only where
 * processing would breach the person's personality rights (article 30), so a category may leave its
 * `basis` out.
 */
export type FadpBasis =
  | "consent"
  | "legal-obligation"
  | "vital-interests"
  | "legitimate-interests"
  | "contract";

/**
 * Every basis, in the order of article 31 of the FADP.
 */
export const FADP_BASES: readonly FadpBasis[] = [
  "consent",
  "legal-obligation",
  "vital-interests",
  "legitimate-interests",
  "contract",
];

/**
 * What a category declares under `fadp` as its `erasureExemption`, to be kept past a forgetting on
 * an interest that overrides the person's: `legal-claims` or `public-interest` (article 31(1)), or
 * `archiving-research-or-statistics`, for a category processed for such a purpose (31(2)(e)). Never
 * on `consent`.
 */
export type FadpErasureExemption =
  | "legal-claims"
  | "public-interest"
  | "archiving-research-or-statistics";

/**
 * Every exemption a category may claim under `fadp`, in the order of article 31.
 */
export const FADP_ERASURE_EXEMPTIONS: readonly FadpErasureExemption[] = [
  "legal-claims",
  "public-interest",
  "archiving-research-or-statistics",
];

/**
 * What an automated decision may declare under `fadp` as its `ground`, each an exception of article
 * 21(3) to telling the person of it and having a person review it: it concludes or performs a
 * `contract` with them, which holds only where it grants what they asked for (21(3)(a)), so the
 * export tells them of the review all the same; or they gave their `explicit-consent` to it being
 * automated (21(3)(b)). The act asks for none, so a decision may leave it out.
 */
export type FadpAutomatedDecisionGround = "contract" | "explicit-consent";

/**
 * Every ground, in the order of article 21(3) of the FADP.
 */
export const FADP_AUTOMATED_DECISION_GROUNDS: readonly FadpAutomatedDecisionGround[] = [
  "contract",
  "explicit-consent",
];

/**
 * The kinds the FADP calls sensitive personal data (article 5(c)): those of `SpecialCategoryKind`,
 * and data on criminal and administrative proceedings and sanctions, on social assistance and on the
 * intimate sphere.
 */
export type FadpSensitiveKind = Extract<
  PersonalDataKind,
  | "ethnicity"
  | "beliefs"
  | "political-views"
  | "union-membership"
  | "health"
  | "health-ids"
  | "genetic"
  | "biometric"
  | "sexuality"
  | "criminal-records"
  | "administrative-sanctions"
  | "social-assistance"
  | "intimate-life"
>;

/**
 * Every kind the FADP calls sensitive.
 */
export const FADP_SENSITIVE_KINDS: readonly FadpSensitiveKind[] = [
  ...SPECIAL_CATEGORY_KINDS,
  "criminal-records",
  "administrative-sanctions",
  "social-assistance",
  "intimate-life",
];

// The words of the FADP's that rest on a rule of Swiss law, by the field that gives them.
export const FADP_NORMS = { basis: ["legal-obligation"] } as const;

/**
 * The sensitive personal data a category holds, as the FADP deduces it from its `holds`.
 */
export interface FadpSensitiveData {
  readonly kinds: readonly [FadpSensitiveKind, ...FadpSensitiveKind[]];
}

/**
 * What keeps a category past a forgetting under the FADP: its `legal-obligation` or the exemption it
 * claims, with the article that names it.
 */
export interface FadpExportedErasureExemption {
  readonly exemption: "legal-obligation" | FadpErasureExemption;
  readonly article: string;
}

/**
 * What the FADP says of a category of personal data, as `bounda.personal-data.ts` declares it.
 */
export interface FadpCategory {
  /**
   * What article 31 justifies it by; `null` for one that declares none, as the default category.
   */
  readonly basis: FadpBasis | null;
  /**
   * The sensitive personal data it holds; `null` for none, and for the default category, whose
   * data nobody named.
   */
  readonly sensitive: FadpSensitiveData | null;
  /**
   * What keeps it past a forgetting; none when erasure reaches it.
   */
  readonly erasureExemptions: readonly FadpExportedErasureExemption[];
}

/**
 * What the FADP says of an automated decision: the ground it declares, `null` for none.
 */
export interface FadpAutomatedDecision {
  readonly ground: FadpAutomatedDecisionGround | null;
}

/**
 * What the FADP says of a category a recipient was disclosed, or may receive: its basis, `null` for
 * one that declares none, the default category or one the app no longer has.
 */
export interface FadpRecipientCategory {
  readonly basis: FadpBasis | null;
}

/**
 * What allows, under articles 16 and 17 of the FADP, keeping a store in another place than
 * `storage`'s, with the article it rests on.
 */
export interface FadpStoreTransfer {
  /**
   * The safeguard the store declares, or `adequacy` in a country of `FADP_ADEQUATE_COUNTRIES`.
   */
  readonly safeguard: "adequacy" | FadpStoreSafeguard;
  /**
   * The article of the FADP, or of its Ordinance, as `12 DPO`.
   */
  readonly article: string;
  /**
   * The country the store is in; `null` for one kept in an area, such as `"eu"`, whose location does
   * not say which country the data goes to: naming it to the person is the app's (article 19(4)).
   */
  readonly country: CountryCode | null;
  /**
   * The legal regime the store is under, as `regimeOf` names its location.
   */
  readonly regime: LegalRegime;
  /**
   * The partial adequacy decision the store rests on, whose `condition` you verify of the provider
   * keeping it; `null` unless the safeguard is the one of `FADP_PARTIAL_ADEQUACY` for its regime.
   */
  readonly partialAdequacy: FadpPartialAdequacy | null;
}

/**
 * What the FADP says of where a store keeps data: the transfer keeping it there is; `null` when it is
 * kept where `storage` is, or in Switzerland. Two countries of the European Economic Area are two
 * places.
 */
export interface FadpStore {
  readonly transfer: FadpStoreTransfer | null;
}

/**
 * A right of the person over their data under the FADP. `note-of-dispute` has data marked as disputed
 * where neither its accuracy nor its inaccuracy can be established, `prohibition-of-processing` and
 * `prohibition-of-disclosure` have a processing or its disclosure to third parties stopped,
 * `human-intervention` has an automated decision reviewed by a person, and `complaint` is a report
 * to the Federal Data Protection and Information Commissioner.
 */
export type FadpPersonalDataRight =
  | "access"
  | "portability"
  | "rectification"
  | "note-of-dispute"
  | "erasure"
  | "prohibition-of-processing"
  | "prohibition-of-disclosure"
  | "human-intervention"
  | "complaint";

/**
 * A right the person has under the FADP, with the categories it reaches; `null` for every one of
 * their data.
 */
export interface FadpExportedRight {
  readonly right: FadpPersonalDataRight;
  /**
   * The article of the FADP that gives it, by its number.
   */
  readonly article: string;
  readonly categories: readonly string[] | null;
}

/**
 * What the FADP says of a person's export as a whole: their rights, each with the categories it
 * reaches, and the article behind each reason a record's `withheld` may name.
 */
export interface FadpExport {
  readonly rights: readonly FadpExportedRight[];
  readonly withheld: readonly GdprWithholding[];
}

/**
 * What the FADP says of the record of processing activities as a whole: the article that asks for it,
 * and the one behind each reason an export holds a value back for.
 */
export interface FadpRecord {
  readonly article: string;
  readonly withheld: readonly GdprWithholding[];
}
