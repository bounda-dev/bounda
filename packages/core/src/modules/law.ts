import type {
  CCPA_NORMS,
  CcpaBasis,
  CcpaDecisionSubject,
  CcpaErasureExemption,
  CcpaRecipientKind,
  CcpaUndisclosedKind,
  NO_SALE,
} from "./ccpa.ts";
import type {
  FADP_NORMS,
  FadpAutomatedDecisionGround,
  FadpBasis,
  FadpErasureExemption,
} from "./fadp.ts";
import type {
  FadpAdequateCountry,
  FadpPartiallyAdequateCountry,
  FadpPartialSafeguard,
  FadpTransferSafeguard,
} from "./fadp-transfer.ts";
import type {
  LGPD_NORMS,
  LgpdBasis,
  LgpdErasureExemption,
  LgpdSensitiveKind,
  LgpdSpecialData,
} from "./lgpd.ts";
import type {
  LgpdAdequateCountry,
  LgpdStoreSafeguard,
  LgpdTransferSafeguard,
} from "./lgpd-transfer.ts";
import type {
  AutomatedDecisionGround,
  CriminalOffenceData,
  DeclaredErasureExemption,
  GDPR_NORMS,
  LegalBasis,
  SpecialCategoryData,
} from "./personal-data.ts";
import type { SpecialCategoryKind } from "./personal-data-kind.ts";
import type {
  AdequateCountry,
  EeaCountry,
  NoSafeguard,
  PartiallyAdequateCountry,
  PartialSafeguard,
  RecipientKind,
  TransferSafeguard,
} from "./recipient.ts";
import type {
  UK_GDPR_NORMS,
  UkCriminalOffenceData,
  UkLegalBasis,
  UkSpecialCategoryData,
} from "./uk-gdpr.ts";
import type {
  UkAdequateCountry,
  UkPartiallyAdequateCountry,
  UkPartialSafeguard,
  UkTransferSafeguard,
} from "./uk-transfer.ts";

// What each law Bounda admits has a say on in a declaration, by the law's name, and the words it
// admits there: the keys are the laws, and a law has no key for what it has no notion of. Its
// `transfer` is a `TransferVocabulary`: where sending data is a transfer under it, and what one
// rests on. Its `norms` are the words among its own that rest on a rule of that law, which another law
// that has the same word has no such rule for. `grounds` says a law asks a decision for its `ground`
// where it decides on special categories of data alone, and `optional` names the fields, `basis` or
// `ground`, it lets a declaration leave out. `ownName` names those, `basis` or `kind`, that an app
// under several laws gives it under its own name alone. `specialKinds` are the kinds of data a law asks a
// category's `special` for, and `conditionForBasis` says that condition stands in for the category's
// `basis`, which the law then does not read. `undisclosedKinds` are the kinds of data an export under
// it never discloses, which a category in use holds beside no other kind, and `exportedAlone` says a
// person's export is asked under it alone. `law-errors.test.ts`, `optional-field-errors.test.ts`,
// `recipient-errors.test.ts` and `export-errors.test.ts` add a law of their own to it, which is how
// they hold an app under two.
export interface LawVocabularies {
  readonly gdpr: {
    readonly basis: LegalBasis;
    readonly special: SpecialCategoryData;
    readonly specialKinds: SpecialCategoryKind;
    readonly criminal: CriminalOffenceData;
    readonly erasureExemption: DeclaredErasureExemption;
    readonly ground: AutomatedDecisionGround;
    readonly kind: RecipientKind;
    readonly norms: {
      readonly basis: (typeof GDPR_NORMS)["basis"][number];
      readonly special: { readonly condition: (typeof GDPR_NORMS)["special"][number] };
      readonly ground: (typeof GDPR_NORMS)["ground"][number];
    };
    readonly transfer: {
      readonly within: EeaCountry;
      readonly adequate: AdequateCountry;
      readonly partial: {
        readonly [Country in PartiallyAdequateCountry]: PartialSafeguard<Country>;
      };
      readonly safeguard: Exclude<TransferSafeguard, PartialSafeguard>;
      readonly occasional: "derogation";
    };
  };
  readonly "uk-gdpr": {
    readonly basis: UkLegalBasis;
    readonly special: UkSpecialCategoryData;
    readonly specialKinds: SpecialCategoryKind;
    readonly criminal: UkCriminalOffenceData;
    readonly erasureExemption: DeclaredErasureExemption;
    readonly ground: AutomatedDecisionGround;
    readonly grounds: "special";
    readonly kind: RecipientKind;
    readonly norms: {
      readonly basis: (typeof UK_GDPR_NORMS)["basis"][number];
      readonly special: { readonly condition: (typeof UK_GDPR_NORMS)["special"][number] };
      readonly ground: (typeof UK_GDPR_NORMS)["ground"][number];
    };
    readonly transfer: {
      readonly within: "GB";
      readonly adequate: UkAdequateCountry;
      readonly partial: {
        readonly [Country in UkPartiallyAdequateCountry]: UkPartialSafeguard<Country>;
      };
      readonly safeguard: Exclude<UkTransferSafeguard, UkPartialSafeguard>;
      readonly occasional: "derogation";
    };
  };
  readonly fadp: {
    readonly basis: FadpBasis;
    readonly erasureExemption: FadpErasureExemption;
    readonly ground: FadpAutomatedDecisionGround;
    readonly optional: "basis" | "ground";
    readonly kind: RecipientKind;
    readonly norms: { readonly basis: (typeof FADP_NORMS)["basis"][number] };
    readonly transfer: {
      readonly within: "CH";
      readonly adequate: FadpAdequateCountry;
      readonly partial: {
        readonly [Country in FadpPartiallyAdequateCountry]: FadpPartialSafeguard<Country>;
      };
      readonly safeguard: Exclude<FadpTransferSafeguard, FadpPartialSafeguard>;
      readonly occasional: "derogation";
    };
  };
  readonly lgpd: {
    readonly basis: LgpdBasis;
    readonly special: LgpdSpecialData;
    readonly specialKinds: LgpdSensitiveKind;
    readonly conditionForBasis: true;
    readonly erasureExemption: LgpdErasureExemption;
    readonly kind: RecipientKind;
    readonly norms: {
      readonly basis: (typeof LGPD_NORMS)["basis"][number];
      readonly special: { readonly condition: (typeof LGPD_NORMS)["special"][number] };
    };
    readonly transfer: {
      readonly within: "BR";
      readonly adequate: LgpdAdequateCountry;
      readonly partial: Readonly<Record<never, never>>;
      readonly safeguard: LgpdTransferSafeguard;
      readonly occasional: Exclude<LgpdTransferSafeguard, LgpdStoreSafeguard>;
    };
  };
  readonly ccpa: {
    readonly basis: CcpaBasis;
    readonly erasureExemption: CcpaErasureExemption;
    readonly about: CcpaDecisionSubject;
    readonly optional: "basis";
    readonly ownName: "basis" | "kind";
    // The second member takes nothing: the compiler prints why where it refuses a sale.
    readonly kind: CcpaRecipientKind | NoSafeguard<typeof NO_SALE>;
    readonly undisclosedKinds: CcpaUndisclosedKind;
    readonly exportedAlone: true;
    readonly norms: { readonly basis: (typeof CCPA_NORMS)["basis"][number] };
  };
}

/**
 * A privacy law Bounda admits: one whose rights, articles, legal bases and transfers it knows how
 * to tell, as `bounda.personal-data.ts` names it in `laws`. `gdpr` is the General Data Protection
 * Regulation, Regulation (EU) 2016/679; `uk-gdpr` is that of the United Kingdom, with the Data
 * Protection Act 2018; `fadp` is the Federal Act on Data Protection of Switzerland, with its
 * Ordinance (DPO); `lgpd` is the General Data Protection Law of Brazil, Law 13,709/2018, with the
 * resolutions of its national authority (ANPD) on transfers; `ccpa` is the California Consumer
 * Privacy Act, sections 1798.100 to 1798.199.100 of the Civil Code, with the regulations of the
 * California Privacy Protection Agency.
 */
export type PrivacyLaw = keyof LawVocabularies;

/**
 * Every law Bounda admits.
 */
export const PRIVACY_LAWS: readonly PrivacyLaw[] = ["gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"];

// Every list of `All` that names at least one and none twice.
export type Distinct<All extends string, Each extends string = All> = Each extends All
  ?
      | readonly [Each]
      | ([Exclude<All, Each>] extends [never]
          ? never
          : readonly [Each, ...Distinct<Exclude<All, Each>>])
  : never;

/**
 * What `bounda.personal-data.ts` exports as `laws`: the privacy laws the app is under, at least one
 * and none twice. `exportPersonalData`, a tenant's export, the record of processing and
 * `recipientsOf` say under each one's name, in `laws`, what that law says of what they tell. An app
 * without a `bounda.personal-data.ts` is under the GDPR.
 */
export type PersonalDataLaws = Distinct<PrivacyLaw>;

// The laws a project registered: the GDPR alone where it registered none, or what it registered is
// not `PersonalDataLaws`, `any` included, as a `Register` written by hand may be, so that no list
// of laws leaves a declaration under none.
export type RegisteredLaws<Registered> = Registered extends {
  readonly laws: infer Laws extends PersonalDataLaws;
}
  ? 0 extends 1 & Laws
    ? ["gdpr"]
    : Laws
  : ["gdpr"];
