import type { AppLaws } from "../register/index.ts";
import type {
  GdprAutomatedDecision,
  GdprCategory,
  GdprExport,
  GdprRecipientCategory,
  GdprRecord,
  GdprStore,
} from "./gdpr.ts";
import type { PrivacyLaw } from "./law.ts";
import type { GdprRecipient } from "./recipient.ts";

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
}

// What every law is asked about.
export type LawSubject = keyof LawStatements[PrivacyLaw];

/**
 * What the laws the project registers say of one `Subject`, by the law's name: the `laws` of an
 * export, of the record of processing, of a status and of each thing they list. The GDPR's alone
 * when no project is registered.
 */
// Through a conditional type, which leaves the object without the alias's name: a hover prints its
// members.
export type AppLawStatements<Subject extends LawSubject> = [Subject] extends [never]
  ? never
  : { readonly [Law in AppLaws[number]]: LawStatements[Law][Subject] };
