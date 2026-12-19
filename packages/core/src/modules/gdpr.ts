import type { LegalRegime } from "./data-location.ts";
import type {
  AutomatedDecisionGround,
  CriminalOffenceData,
  ErasureExemption,
  LegalBasis,
  SpecialCategoryCondition,
} from "./personal-data.ts";
import type { SpecialCategoryKind } from "./personal-data-kind.ts";
import type { PartialAdequacy, StoreSafeguard } from "./recipient.ts";

/**
 * An exemption of article 17(3) that keeps a category past a forgetting, with its point:
 * `legal-obligation` and `public-task` 17(3)(b), `public-health` (c),
 * `archiving-research-or-statistics` (d), `legal-claims` (e).
 */
export interface ExportedErasureExemption {
  readonly exemption: ErasureExemption;
  readonly article: string;
}

/**
 * The special categories of data a category holds: those of its `holds` that article 9(1) of the
 * GDPR lists, and the condition of article 9(2) it is processed on.
 */
export interface GdprSpecialCategories {
  readonly kinds: readonly [SpecialCategoryKind, ...SpecialCategoryKind[]];
  readonly condition: SpecialCategoryCondition;
}

/**
 * What the GDPR says of a category of personal data, as `bounda.personal-data.ts` declares it.
 */
export interface GdprCategory {
  /**
   * The lawful basis of article 6(1) it is processed on; `null` for the default category, which
   * declares none.
   */
  readonly basis: LegalBasis | null;
  /**
   * The special categories of data it holds and their condition of article 9(2); `null` for none.
   */
  readonly special: GdprSpecialCategories | null;
  /**
   * The authority of article 10 it processes criminal data under; `null` for none.
   */
  readonly criminal: CriminalOffenceData | null;
  /**
   * The exemptions of article 17(3) that keep it past a forgetting; none when erasure reaches it.
   */
  readonly erasureExemptions: readonly ExportedErasureExemption[];
}

/**
 * What the GDPR says of an automated decision: the exception of article 22(2) that allows it.
 */
export interface GdprAutomatedDecision {
  readonly ground: AutomatedDecisionGround;
}

/**
 * What the GDPR says of a category a recipient was disclosed, or may receive: its lawful basis,
 * `null` for the default category or one the app no longer has.
 */
export interface GdprRecipientCategory {
  readonly basis: LegalBasis | null;
}

/**
 * What allows, under chapter V of the GDPR, keeping a store under another legal regime than
 * `storage`'s, with the article it rests on.
 */
export interface StoreTransfer {
  /**
   * The safeguard the store declares, or `adequacy` in a country whose adequacy decision covers it
   * whole.
   */
  readonly safeguard: "adequacy" | StoreSafeguard;
  readonly article: string;
  /**
   * The legal regime the store is under, as `regimeOf` names its location.
   */
  readonly regime: LegalRegime;
  /**
   * The partial adequacy decision the store rests on, whose `condition` you verify of the provider
   * keeping it; `null` unless the safeguard is the one of `PARTIAL_ADEQUACY` for its regime.
   */
  readonly partialAdequacy: PartialAdequacy | null;
}

/**
 * What the GDPR says of where a store keeps data: the transfer keeping it there is; `null` when it
 * is kept where `storage` is, or in the European Economic Area.
 */
export interface GdprStore {
  readonly transfer: StoreTransfer | null;
}

/**
 * A right of the person over their data, as the GDPR names them: `access` (article 15),
 * `rectification` (16), `erasure` (17), `restriction` (18), `portability` (20), `objection` on
 * grounds of their particular situation (21(1)), `objection-to-direct-marketing`, at any time and
 * with nothing weighed (21(2)), `objection-to-research-or-statistics` (21(6)),
 * `withdraw-consent` (7(3)), `human-intervention` in an automated decision (22(3)), and
 * `complaint` to a supervisory authority (77).
 */
export type PersonalDataRight =
  | "access"
  | "rectification"
  | "erasure"
  | "restriction"
  | "portability"
  | "objection"
  | "objection-to-direct-marketing"
  | "objection-to-research-or-statistics"
  | "withdraw-consent"
  | "human-intervention"
  | "complaint";

/**
 * A right the person has, as article 15(1)(e) and (f) ask they be told, with its article and the
 * categories it reaches, from the basis each declares, and the condition of article 9(2) and the
 * purposes where they change them: special categories of data on `explicit-consent` can be
 * withdrawn and are portable, whatever the basis; erasure leaves out what an exemption of article
 * 17(3) keeps; direct marketing and research or statistics can be objected to; `null` for every
 * one of their data.
 */
export interface ExportedRight {
  readonly right: PersonalDataRight;
  readonly article: string;
  readonly categories: readonly string[] | null;
}

/**
 * Why an export holds a value of a record back: `rights-of-others`, since the value is text the
 * app's code wrote while it read data of someone else besides the person, and may quote it.
 */
export type WithholdingReason = "rights-of-others";

/**
 * A reason an export holds a value back for, with the article of the GDPR that asks for it:
 * `rights-of-others`, 15(4).
 */
export interface GdprWithholding {
  readonly reason: WithholdingReason;
  readonly article: string;
}

/**
 * What the GDPR says of a person's export as a whole: their rights, each with the categories it
 * reaches, and the article behind each reason a record's `withheld` may name.
 */
export interface GdprExport {
  readonly rights: readonly ExportedRight[];
  readonly withheld: readonly GdprWithholding[];
}

/**
 * What the GDPR says of the record of processing activities as a whole: the article that asks for
 * it, and the one behind each reason an export holds a value back for.
 */
export interface GdprRecord {
  readonly article: string;
  readonly withheld: readonly GdprWithholding[];
}
