import type { AppLaws } from "../register/index.ts";
import type {
  CcpaAutomatedDecision,
  CcpaCategory,
  CcpaExport,
  CcpaRecipient,
  CcpaRecipientCategory,
  CcpaRecord,
  CcpaStore,
} from "./ccpa.ts";
import type {
  FadpAutomatedDecision,
  FadpCategory,
  FadpExport,
  FadpRecipientCategory,
  FadpRecord,
  FadpStore,
} from "./fadp.ts";
import type { FadpRecipient } from "./fadp-transfer.ts";
import type {
  GdprAutomatedDecision,
  GdprCategory,
  GdprExport,
  GdprRecipientCategory,
  GdprRecord,
  GdprStore,
} from "./gdpr.ts";
import type { PrivacyLaw } from "./law.ts";
import type {
  LgpdAutomatedDecision,
  LgpdCategory,
  LgpdExport,
  LgpdRecipientCategory,
  LgpdRecord,
  LgpdStore,
} from "./lgpd.ts";
import type { LgpdRecipient } from "./lgpd-transfer.ts";
import type { GdprRecipient } from "./recipient.ts";
import type {
  UkGdprAutomatedDecision,
  UkGdprCategory,
  UkGdprExport,
  UkGdprRecipientCategory,
  UkGdprRecord,
  UkGdprStore,
} from "./uk-gdpr.ts";
import type { UkGdprRecipient } from "./uk-transfer.ts";

/**
 * What each privacy law says in what an app reads of its personal data, by the law's name, each law
 * in types of its own: of a `category`, an automated `decision`, a `recipient`, a category a
 * recipient was disclosed or may receive (`recipientCategory`) and the place a `store` keeps data
 * in, and of a person's `export` and the `record` of processing as a whole.
 */
export interface LawStatements {
  readonly gdpr: {
    readonly category: GdprCategory;
    readonly decision: GdprAutomatedDecision;
    readonly recipient: GdprRecipient;
    readonly recipientCategory: GdprRecipientCategory;
    readonly store: GdprStore;
    readonly export: GdprExport;
    readonly record: GdprRecord;
  };
  readonly "uk-gdpr": {
    readonly category: UkGdprCategory;
    readonly decision: UkGdprAutomatedDecision;
    readonly recipient: UkGdprRecipient;
    readonly recipientCategory: UkGdprRecipientCategory;
    readonly store: UkGdprStore;
    readonly export: UkGdprExport;
    readonly record: UkGdprRecord;
  };
  readonly fadp: {
    readonly category: FadpCategory;
    readonly decision: FadpAutomatedDecision;
    readonly recipient: FadpRecipient;
    readonly recipientCategory: FadpRecipientCategory;
    readonly store: FadpStore;
    readonly export: FadpExport;
    readonly record: FadpRecord;
  };
  readonly lgpd: {
    readonly category: LgpdCategory;
    readonly decision: LgpdAutomatedDecision;
    readonly recipient: LgpdRecipient;
    readonly recipientCategory: LgpdRecipientCategory;
    readonly store: LgpdStore;
    readonly export: LgpdExport;
    readonly record: LgpdRecord;
  };
  readonly ccpa: {
    readonly category: CcpaCategory;
    readonly decision: CcpaAutomatedDecision;
    readonly recipient: CcpaRecipient;
    readonly recipientCategory: CcpaRecipientCategory;
    readonly store: CcpaStore;
    readonly export: CcpaExport;
    readonly record: CcpaRecord;
  };
}

// What every law is asked about.
export type LawSubject = keyof LawStatements[PrivacyLaw];

// A law of `Law`, every one of the app's for `never`, which stands for no law named: a type that
// tells of a thing says so by leaving `Law` out.
export type ToldLaw<Law extends PrivacyLaw> = [Law] extends [never] ? AppLaws[number] : Law;

/**
 * What the laws the project registers say of one `Subject`, by the law's name: the `laws` of an
 * export, of the record of processing, of a status and of each thing they list. The GDPR's alone
 * when no project is registered. Under two laws or more each may be missing, since a tenant may be
 * under some of them alone, as `runtime.personalData.laws` says. `Law` names laws that were asked
 * for, as an export's are: those are there, and no other.
 */
// Through a conditional type, which leaves the object without the alias's name: a hover prints its
// members.
export type AppLawStatements<Subject extends LawSubject, Law extends PrivacyLaw = never> = [
  Subject,
] extends [never]
  ? never
  : [Law] extends [never]
    ? AppLaws extends readonly [PrivacyLaw]
      ? { readonly [Each in AppLaws[number]]: LawStatements[Each][Subject] }
      : { readonly [Each in AppLaws[number]]?: LawStatements[Each][Subject] }
    : { readonly [Each in Law]: LawStatements[Each][Subject] };
