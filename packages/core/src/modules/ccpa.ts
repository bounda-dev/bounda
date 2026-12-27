import type { WithholdingReason } from "./gdpr.ts";
import type { PersonalDataKind } from "./personal-data-kind.ts";

/**
 * What a category may declare as its `basis` under the California Consumer Privacy Act (CCPA), which
 * asks for none: a `legal-obligation`, a law the business must comply with by keeping the data
 * (section 1798.105(d)(8) of the Civil Code). Every other `basis` is another law's, and it reads none.
 */
export type CcpaBasis = "legal-obligation";

/**
 * Every basis a category may declare under `ccpa`.
 */
export const CCPA_BASES: readonly CcpaBasis[] = ["legal-obligation"];

/**
 * What a category declares under `ccpa` as its `erasureExemption`, to be kept past a forgetting:
 * `legal-claims`, to exercise or defend them (section 1798.145(a)(1)(E)), and `consented-research`,
 * public or peer-reviewed research the person gave informed consent to, and which deleting the data
 * would render impossible or seriously impair (section 1798.105(d)(6)), for a category processed for
 * research or statistics.
 */
export type CcpaErasureExemption = "legal-claims" | "consented-research";

/**
 * Every exemption a category may claim under `ccpa`.
 */
export const CCPA_ERASURE_EXEMPTIONS: readonly CcpaErasureExemption[] = [
  "legal-claims",
  "consented-research",
];

/**
 * Who a recipient is to the business under the CCPA: a `service-provider` (section 1798.140(ag)) or a
 * `contractor` (1798.140(j)), each under a contract that keeps it from using the data for anything
 * else, or a `third-party`, anyone else (1798.140(ai)). A recipient the data is sold to, or shared
 * with for cross-context behavioral advertising, has no word: Bounda has no way yet for a person to
 * opt out of either (1798.120).
 */
export type CcpaRecipientKind = "service-provider" | "contractor" | "third-party";

/**
 * Every kind of recipient under `ccpa`.
 */
export const CCPA_RECIPIENT_KINDS: readonly CcpaRecipientKind[] = [
  "service-provider",
  "contractor",
  "third-party",
];

// Why a recipient under `ccpa` is neither, as the types and the start say it.
export const NO_SALE =
  "Bounda does not admit selling or sharing personal data under ccpa: it has no way yet for a person to opt out of it (section 1798.120)";

// The words the CCPA has for it that no declaration may give.
export type CcpaUnadmittedKind = "sale" | "sharing";

export const CCPA_UNADMITTED_KINDS: readonly CcpaUnadmittedKind[] = ["sale", "sharing"];

/**
 * What an automated decision is about, as the regulations of the CCPA name the significant ones
 * (11 CCR 7001(ddd)): whether the person is given or denied `financial-services` or lending,
 * `housing`, `education` enrolment or opportunities, `employment` or contracting opportunities or
 * compensation, or `healthcare` services; and `other` for any other, which gives them no right over it.
 */
export type CcpaDecisionSubject =
  | "financial-services"
  | "housing"
  | "education"
  | "employment"
  | "healthcare"
  | "other";

/**
 * Every subject of a decision: the significant ones, in the order of the regulations, then `other`.
 */
export const CCPA_DECISION_SUBJECTS: readonly CcpaDecisionSubject[] = [
  "financial-services",
  "housing",
  "education",
  "employment",
  "healthcare",
  "other",
];

/**
 * The kinds the CCPA calls sensitive personal information (section 1798.140(ae)).
 * `bank-or-card-numbers` are only beside `credentials`, the code or password that opens the account.
 */
export type CcpaSensitiveKind = Extract<
  PersonalDataKind,
  | "government-ids"
  | "credentials"
  | "bank-or-card-numbers"
  | "location"
  | "ethnicity"
  | "citizenship-or-immigration"
  | "beliefs"
  | "union-membership"
  | "private-messages"
  | "genetic"
  | "neural"
  | "biometric"
  | "health"
  | "health-ids"
  | "sexuality"
>;

/**
 * Every kind the CCPA calls sensitive, in the order of section 1798.140(ae).
 */
export const CCPA_SENSITIVE_KINDS: readonly CcpaSensitiveKind[] = [
  "government-ids",
  "credentials",
  "bank-or-card-numbers",
  "location",
  "ethnicity",
  "citizenship-or-immigration",
  "beliefs",
  "union-membership",
  "private-messages",
  "genetic",
  "neural",
  "biometric",
  "health",
  "health-ids",
  "sexuality",
];

/**
 * The kinds the regulations of the CCPA forbid showing in an answer to a request to know, even to the
 * person, who is told that the business has them (11 CCR 7024(d)). A category in use that holds one
 * holds no kind but these.
 */
export type CcpaUndisclosedKind = Extract<
  PersonalDataKind,
  "government-ids" | "bank-or-card-numbers" | "health-ids" | "credentials" | "biometric"
>;

/**
 * Every kind an export under `ccpa` holds back.
 */
export const CCPA_UNDISCLOSED_KINDS: readonly CcpaUndisclosedKind[] = [
  "government-ids",
  "bank-or-card-numbers",
  "health-ids",
  "credentials",
  "biometric",
];

// The words of the CCPA's that rest on a rule the business must comply with, by the field that gives
// them.
export const CCPA_NORMS = { basis: ["legal-obligation"] } as const;

/**
 * A category of personal information the CCPA enumerates (section 1798.140(v)(1)), which a privacy
 * policy names its data by (section 1798.130(c)): its `letter` there, and its `name` in the words of
 * the act. What it adds as (L), sensitive personal information, is `CcpaSensitiveData`.
 */
export interface CcpaEnumeratedCategory {
  readonly letter: "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J" | "K";
  readonly name: string;
}

/**
 * The sensitive personal information a category holds, as the CCPA deduces it from its `holds`, with
 * the points of section 1798.140(ae) that name it, as `(1)(A)`.
 */
export interface CcpaSensitiveData {
  readonly kinds: readonly [CcpaSensitiveKind, ...CcpaSensitiveKind[]];
  readonly points: readonly [string, ...string[]];
}

/**
 * What keeps a category past a forgetting under the CCPA: its `legal-obligation` or the exemption it
 * claims, with the section of the Civil Code it rests on.
 */
export interface CcpaExportedErasureExemption {
  readonly exemption: CcpaBasis | CcpaErasureExemption;
  readonly article: string;
}

/**
 * What the CCPA says of a category of personal data, as `bounda.personal-data.ts` declares it.
 */
export interface CcpaCategory {
  /**
   * `legal-obligation` where the declaration gives it under `ccpa`; `null` otherwise.
   */
  readonly basis: CcpaBasis | null;
  /**
   * The categories of the act what it holds falls in, in its order; none for what the act does not
   * enumerate, and for the default category, whose data nobody named.
   */
  readonly enumerated: readonly CcpaEnumeratedCategory[];
  /**
   * The sensitive personal information it holds; `null` for none, and for the default category.
   */
  readonly sensitive: CcpaSensitiveData | null;
  /**
   * What keeps it past a forgetting; none when deletion reaches it.
   */
  readonly erasureExemptions: readonly CcpaExportedErasureExemption[];
}

/**
 * What the CCPA says of an automated decision: what it is `about`, as the declaration gives it.
 */
export interface CcpaAutomatedDecision {
  readonly about: CcpaDecisionSubject;
}

/**
 * What the CCPA says of a recipient: who it is to the business.
 */
export interface CcpaRecipient {
  readonly kind: CcpaRecipientKind;
  /**
   * Always `null`: the CCPA has no rule on sending data to another country.
   */
  readonly transfer: null;
}

/**
 * What the CCPA says of a category a recipient was disclosed, or may receive: `legal-obligation`
 * where it declares it, `null` otherwise and for a category the app no longer has.
 */
export interface CcpaRecipientCategory {
  readonly basis: CcpaBasis | null;
}

/**
 * What the CCPA says of where a store keeps data: nothing.
 */
export interface CcpaStore {
  /**
   * Always `null`: the CCPA has no rule on keeping data in another country.
   */
  readonly transfer: null;
}

/**
 * A right of the person over their data under the CCPA: to `know` what is collected, where it comes
 * from, why and whom it is disclosed to (sections 1798.110 and 1798.115), its `deletion` (1798.105)
 * and `correction` (1798.106), a `portable-copy` (1798.130(a)(3)(B)(iii)), and `no-retaliation` for
 * exercising any of them (1798.125); of an automated decision about one of the significant subjects
 * of `CcpaDecisionSubject`, `decision-access`, to know how it was made (11 CCR 7222), and
 * `decision-opt-out`, to opt out of it or appeal to a person (11 CCR 7221); and a `complaint` to the
 * California Privacy Protection Agency (11 CCR 7300).
 */
export type CcpaPersonalDataRight =
  | "know"
  | "deletion"
  | "correction"
  | "portable-copy"
  | "no-retaliation"
  | "decision-access"
  | "decision-opt-out"
  | "complaint";

/**
 * A right the person has under the CCPA, with the categories it reaches; `null` for every one of
 * their data.
 */
export interface CcpaExportedRight {
  readonly right: CcpaPersonalDataRight;
  /**
   * The section of the Civil Code that gives it, as `1798.105`, or that of the regulations, as
   * `11 CCR 7222`.
   */
  readonly article: string;
  readonly categories: readonly string[] | null;
}

/**
 * A reason an export under the CCPA holds a value back for, with the section it rests on:
 * `rights-of-others` (1798.145(k)), and `never-disclosed`, a value of a kind of
 * `CcpaUndisclosedKind`, or a text that may quote one (11 CCR 7024(d)).
 */
export interface CcpaWithholding {
  readonly reason: WithholdingReason | "never-disclosed";
  readonly article: string;
}

/**
 * What the CCPA says of a person's export as a whole: their rights, each with the categories it
 * reaches, and the section behind each reason a record's `withheld` may name.
 */
export interface CcpaExport {
  readonly rights: readonly CcpaExportedRight[];
  readonly withheld: readonly CcpaWithholding[];
}

/**
 * What the CCPA says of the record of processing as a whole: the section that says what a privacy
 * policy names, which the record holds, and the one behind each reason an export holds a value back
 * for.
 */
export interface CcpaRecord {
  readonly article: string;
  readonly withheld: readonly CcpaWithholding[];
}
