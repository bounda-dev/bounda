import type { AppLaws } from "../register/index.ts";
import type {
  PersonalDataForgottenEvent,
  PersonalDataRedactedEvent,
  ProcessingRestrictedEvent,
  ProcessingRestrictionLiftAnnouncedEvent,
  ProcessingRestrictionLiftedEvent,
  TenantForgottenEvent,
} from "./bounda-events.ts";
import type { CcpaUnadmittedKind, NO_SALE } from "./ccpa.ts";
import type { LegalRegime } from "./data-location.ts";
import type { FadpPartiallyAdequateCountry, FadpPartialSafeguard } from "./fadp-transfer.ts";
import type { PrivacyLaw } from "./law.ts";
import type { AppLawStatements, LawStatements, ToldLaw } from "./law-statements.ts";
import type {
  Admits,
  Having,
  Joined,
  NeedingNames,
  PerLaw,
  SafeguardTo,
  Said,
  Transfers,
} from "./per-law.ts";
import type { Depth } from "./personal.ts";
import type {
  IsPerLaw,
  OneOf,
  PerLawFault,
  PersonalCategoryName,
  Quoted,
  RetiredPersonalCategoryName,
} from "./personal-data.ts";
import type { UkPartiallyAdequateCountry, UkPartialSafeguard } from "./uk-transfer.ts";

/**
 * Who a recipient is to the controller, as the GDPR tells them apart: a `processor` that processes
 * the data on the app's behalf (article 28), a `joint-controller` that decides with it why and how
 * (article 26), or a `third-party` that receives it for purposes of its own (article 4(10)).
 */
export type RecipientKind = "processor" | "joint-controller" | "third-party";

/**
 * Every kind of recipient.
 */
export const RECIPIENT_KINDS: readonly RecipientKind[] = [
  "processor",
  "joint-controller",
  "third-party",
];

/**
 * What a transfer to a country outside the European Economic Area rests on when no adequacy
 * decision covers the whole country, as a declaration writes it. A partial adequacy decision
 * (article 45), by the name `PARTIAL_ADEQUACY` gives it: writing it says you verified its
 * `condition` of the recipient. Or a safeguard chapter V of the GDPR names:
 * `standard-contractual-clauses` (article 46(2)(c)), `binding-corporate-rules` (article 47), an
 * approved `code-of-conduct` (article 46(2)(e)), a `certification` (article 46(2)(f)), or a
 * `derogation` for a specific situation (article 49).
 */
export type TransferSafeguard =
  | PartialSafeguard
  | "standard-contractual-clauses"
  | "binding-corporate-rules"
  | "code-of-conduct"
  | "certification"
  | "derogation";

/**
 * Every safeguard a declaration may write, in the order of chapter V.
 */
export const TRANSFER_SAFEGUARDS: readonly TransferSafeguard[] = [
  "data-privacy-framework",
  "pipeda",
  "appi",
  "pipa",
  "standard-contractual-clauses",
  "binding-corporate-rules",
  "code-of-conduct",
  "certification",
  "derogation",
];

/**
 * The article of the GDPR each safeguard rests on, and that of `adequacy`, which a transfer to a
 * country of `ADEQUATE_COUNTRIES` rests on with nothing declared.
 */
export const TRANSFER_ARTICLES: Readonly<Record<"adequacy" | TransferSafeguard, string>> = {
  adequacy: "45",
  "data-privacy-framework": "45",
  pipeda: "45",
  appi: "45",
  pipa: "45",
  "standard-contractual-clauses": "46(2)(c)",
  "binding-corporate-rules": "47",
  "code-of-conduct": "46(2)(e)",
  certification: "46(2)(f)",
  derogation: "49",
};

/**
 * A transfer of personal data to a recipient outside the European Economic Area: what it rests on,
 * the safeguard declared, or `adequacy` for a country whose adequacy decision covers it whole, the
 * article of the GDPR that rests on, and the legal regime the data goes to, as `regimeOf` names the
 * recipient's country.
 */
export interface RecipientTransfer {
  readonly safeguard: "adequacy" | TransferSafeguard;
  readonly article: string;
  readonly regime: LegalRegime;
  /**
   * The partial adequacy decision the transfer rests on, whose `condition` you verify of the
   * recipient; `null` unless the safeguard is the one of `PARTIAL_ADEQUACY` for its country.
   */
  readonly partialAdequacy: PartialAdequacy | null;
}

/**
 * What allows a store, such as the tenant key store or a read model's database, to keep data in
 * another jurisdiction than `storage`: a safeguard of articles 45 to 47. A `derogation` of article
 * 49 covers occasional transfers only, never data kept somewhere for as long as the app runs.
 */
export type StoreSafeguard = Exclude<TransferSafeguard, "derogation">;

/**
 * Every safeguard a store may declare, in the order of chapter V.
 */
export const STORE_SAFEGUARDS: readonly StoreSafeguard[] = [
  "data-privacy-framework",
  "pipeda",
  "appi",
  "pipa",
  "standard-contractual-clauses",
  "binding-corporate-rules",
  "code-of-conduct",
  "certification",
];

/**
 * The countries of the European Economic Area, by their ISO 3166-1 alpha-2 code, and the parts of
 * them ISO 3166-1 codes apart where the GDPR applies as in the rest of the country: the Åland
 * Islands (`AX`, Finland) and the outermost regions of France (`GF`, `GP`, `MF`, `MQ`, `RE`, `YT`).
 * A transfer to one of them needs no safeguard.
 */
export const EEA_COUNTRIES = [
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
 * Every ISO 3166-1 alpha-2 country code.
 */
export const COUNTRY_CODES = [
  "AD",
  "AE",
  "AF",
  "AG",
  "AI",
  "AL",
  "AM",
  "AO",
  "AQ",
  "AR",
  "AS",
  "AT",
  "AU",
  "AW",
  "AX",
  "AZ",
  "BA",
  "BB",
  "BD",
  "BE",
  "BF",
  "BG",
  "BH",
  "BI",
  "BJ",
  "BL",
  "BM",
  "BN",
  "BO",
  "BQ",
  "BR",
  "BS",
  "BT",
  "BV",
  "BW",
  "BY",
  "BZ",
  "CA",
  "CC",
  "CD",
  "CF",
  "CG",
  "CH",
  "CI",
  "CK",
  "CL",
  "CM",
  "CN",
  "CO",
  "CR",
  "CU",
  "CV",
  "CW",
  "CX",
  "CY",
  "CZ",
  "DE",
  "DJ",
  "DK",
  "DM",
  "DO",
  "DZ",
  "EC",
  "EE",
  "EG",
  "EH",
  "ER",
  "ES",
  "ET",
  "FI",
  "FJ",
  "FK",
  "FM",
  "FO",
  "FR",
  "GA",
  "GB",
  "GD",
  "GE",
  "GF",
  "GG",
  "GH",
  "GI",
  "GL",
  "GM",
  "GN",
  "GP",
  "GQ",
  "GR",
  "GS",
  "GT",
  "GU",
  "GW",
  "GY",
  "HK",
  "HM",
  "HN",
  "HR",
  "HT",
  "HU",
  "ID",
  "IE",
  "IL",
  "IM",
  "IN",
  "IO",
  "IQ",
  "IR",
  "IS",
  "IT",
  "JE",
  "JM",
  "JO",
  "JP",
  "KE",
  "KG",
  "KH",
  "KI",
  "KM",
  "KN",
  "KP",
  "KR",
  "KW",
  "KY",
  "KZ",
  "LA",
  "LB",
  "LC",
  "LI",
  "LK",
  "LR",
  "LS",
  "LT",
  "LU",
  "LV",
  "LY",
  "MA",
  "MC",
  "MD",
  "ME",
  "MF",
  "MG",
  "MH",
  "MK",
  "ML",
  "MM",
  "MN",
  "MO",
  "MP",
  "MQ",
  "MR",
  "MS",
  "MT",
  "MU",
  "MV",
  "MW",
  "MX",
  "MY",
  "MZ",
  "NA",
  "NC",
  "NE",
  "NF",
  "NG",
  "NI",
  "NL",
  "NO",
  "NP",
  "NR",
  "NU",
  "NZ",
  "OM",
  "PA",
  "PE",
  "PF",
  "PG",
  "PH",
  "PK",
  "PL",
  "PM",
  "PN",
  "PR",
  "PS",
  "PT",
  "PW",
  "PY",
  "QA",
  "RE",
  "RO",
  "RS",
  "RU",
  "RW",
  "SA",
  "SB",
  "SC",
  "SD",
  "SE",
  "SG",
  "SH",
  "SI",
  "SJ",
  "SK",
  "SL",
  "SM",
  "SN",
  "SO",
  "SR",
  "SS",
  "ST",
  "SV",
  "SX",
  "SY",
  "SZ",
  "TC",
  "TD",
  "TF",
  "TG",
  "TH",
  "TJ",
  "TK",
  "TL",
  "TM",
  "TN",
  "TO",
  "TR",
  "TT",
  "TV",
  "TW",
  "TZ",
  "UA",
  "UG",
  "UM",
  "US",
  "UY",
  "UZ",
  "VA",
  "VC",
  "VE",
  "VG",
  "VI",
  "VN",
  "VU",
  "WF",
  "WS",
  "YE",
  "YT",
  "ZA",
  "ZM",
  "ZW",
] as const;

/**
 * The countries an adequacy decision of the European Commission under article 45 of the GDPR covers
 * whole, as of December 2026, by their ISO 3166-1 alpha-2 code: a transfer there takes no
 * safeguard. The decisions for Canada, Japan, the Republic of Korea and the United States cover some
 * recipients alone, and are in `PARTIAL_ADEQUACY`.
 */
export const ADEQUATE_COUNTRIES = [
  "AD",
  "AR",
  "BR",
  "CH",
  "FO",
  "GB",
  "GG",
  "IL",
  "IM",
  "JE",
  "NZ",
  "UY",
] as const;

/**
 * A country by its ISO 3166-1 alpha-2 code.
 */
export type CountryCode = (typeof COUNTRY_CODES)[number];

/**
 * A country of the European Economic Area.
 */
export type EeaCountry = (typeof EEA_COUNTRIES)[number];

/**
 * A country an adequacy decision of the European Commission covers whole.
 */
export type AdequateCountry = (typeof ADEQUATE_COUNTRIES)[number];

/**
 * An adequacy decision that covers some recipients in its country alone, as a transfer resting on
 * it is told of.
 */
export interface PartialAdequacy {
  /**
   * The decision, as the Official Journal names it.
   */
  readonly decision: string;
  /**
   * The decision's CELEX number, by which EUR-Lex finds it.
   */
  readonly celex: string;
  /**
   * Whom the decision covers, as it says.
   */
  readonly covers: string;
  /**
   * What the recipient, or the provider that keeps a store, must be for a transfer to rest on the
   * decision, which you verify before it does and as long as it does: outside the decision's
   * scope, the transfer needs another safeguard.
   */
  readonly condition: string;
}

/**
 * A partial adequacy decision as `PARTIAL_ADEQUACY` gives it, with the `safeguard` that names it.
 */
export interface PartialAdequacyDecision<Safeguard extends string = string>
  extends PartialAdequacy {
  /**
   * What a recipient or a store resting on the decision declares as its `safeguard`.
   */
  readonly safeguard: Safeguard;
}

/**
 * The adequacy decisions that cover some recipients in their country alone, by its ISO 3166-1
 * alpha-2 code, as of December 2026. A transfer to one of these countries rests on its decision
 * when it declares the decision's `safeguard`, and the record of processing and the exports name
 * the decision's `condition`; otherwise it rests on a safeguard of articles 46 to 49.
 */
export const PARTIAL_ADEQUACY: {
  readonly CA: PartialAdequacyDecision<"pipeda">;
  readonly JP: PartialAdequacyDecision<"appi">;
  readonly KR: PartialAdequacyDecision<"pipa">;
  readonly US: PartialAdequacyDecision<"data-privacy-framework">;
} = {
  CA: {
    safeguard: "pipeda",
    decision: "Commission Decision 2002/2/EC",
    celex: "32002D0002",
    covers:
      "recipients subject to the Personal Information Protection and Electronic Documents Act (PIPEDA)",
    condition:
      "subject to PIPEDA for the data, as a private-sector organisation is for personal information it collects, uses or discloses in the course of commercial activities",
  },
  JP: {
    safeguard: "appi",
    decision: "Commission Implementing Decision (EU) 2019/419",
    celex: "32019D0419",
    covers:
      "business operators subject to the Act on the Protection of Personal Information (APPI), but for those its article 1(2) leaves out",
    condition:
      "a business operator subject to the APPI, no government body, and neither a professional writer nor a press organisation or an academic, religious or political body that processes any of the data for press, academic, religious or political purposes",
  },
  KR: {
    safeguard: "pipa",
    decision: "Commission Implementing Decision (EU) 2022/254",
    celex: "32022D0254",
    covers:
      "entities subject to the Personal Information Protection Act (PIPA), but for those its article 1(2) leaves out",
    condition:
      "subject to PIPA, and neither a religious organisation that processes any of the data for missionary activities, nor a political party that does to nominate candidates, nor an entity overseen by the Financial Services Commission that processes it as personal credit information",
  },
  US: {
    safeguard: "data-privacy-framework",
    decision: "Commission Implementing Decision (EU) 2023/1795",
    celex: "32023D1795",
    covers:
      "organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce",
    condition:
      "on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material",
  },
};

/**
 * A country whose adequacy decision covers some recipients alone, a key of `PARTIAL_ADEQUACY`.
 */
export type PartiallyAdequateCountry = keyof typeof PARTIAL_ADEQUACY;

/**
 * The `safeguard` that a transfer to `Country`, one of `PartiallyAdequateCountry`, declares to
 * rest on its adequacy decision; every country's when `Country` is left out.
 */
export type PartialSafeguard<Country extends PartiallyAdequateCountry = PartiallyAdequateCountry> =
  (typeof PARTIAL_ADEQUACY)[Country]["safeguard"];

declare const refused: unique symbol;

/**
 * The type of a `safeguard` where none is taken: no value has it, and the compiler names the
 * `Reason` to whoever writes one.
 */
export type NoSafeguard<Reason extends string> = Reason & { readonly [refused]: never };

/**
 * What a port module exports as `sendsPersonalData` when its calls send personal data out. Who
 * receives it is the implementation's to say, in its `recipient`.
 */
export interface SendsPersonalData<Category extends string = PersonalCategoryName> {
  /**
   * The categories of personal data the port sends: what a run opened of these categories is
   * recorded as disclosed when it calls the port, and nothing else is.
   */
  readonly categories: readonly [Category, ...Category[]];
  /**
   * The keys the port had before a rename, `"<aggregate or read model>.<port>"`: what was disclosed
   * under them was disclosed through this port, and so is the telling of it.
   */
  readonly formerly?: readonly string[];
}

interface RecipientIdentity {
  /**
   * Who receives the data, as the person is told: the provider's name, `"Mailchimp"`.
   */
  readonly name: string;
  readonly kind: RecipientKind;
  /**
   * The file names the implementation had before a rename, `"mailchimp"`: what was disclosed
   * through them was disclosed through this one, whose recipient is told of it.
   */
  readonly formerly?: readonly string[];
}

/**
 * What an implementation of a port that sends personal data exports as `recipient` in an app under
 * the GDPR alone: who receives it through that implementation, and where; one nothing leaves the
 * app through, such as one in memory, exports `null` instead. A country in the European Economic
 * Area or of `ADEQUATE_COUNTRIES` takes no `safeguard`, one of `PARTIAL_ADEQUACY` takes its
 * decision's, once you verified the recipient is in its scope, or one of articles 46 to 49, and any
 * other country one of these.
 */
export type RecipientDeclaration = RecipientIdentity &
  (
    | {
        readonly country: EeaCountry;
        readonly safeguard?: NoSafeguard<"none: it is in the European Economic Area">;
      }
    | {
        readonly country: AdequateCountry;
        readonly safeguard?: NoSafeguard<"none: an adequacy decision covers the whole country">;
      }
    | {
        readonly [Country in PartiallyAdequateCountry]: {
          readonly country: Country;
          readonly safeguard:
            | PartialSafeguard<Country>
            | Exclude<TransferSafeguard, PartialSafeguard>;
        };
      }[PartiallyAdequateCountry]
    | {
        readonly country: Exclude<
          CountryCode,
          EeaCountry | AdequateCountry | PartiallyAdequateCountry
        >;
        readonly safeguard: Exclude<TransferSafeguard, PartialSafeguard>;
      }
  );

// The countries of which every law of `Laws` takes the same, by what each takes.
type Alike<Laws extends readonly PrivacyLaw[]> = {
  readonly [Country in CountryCode as Transfers<Laws, Country>]: Country;
};

// A recipient under `Laws` in one of the countries of which they take `Taking`, a single object, so
// that the compiler tells one of another by its country. The countries are no argument of it: the
// compiler prints the arguments wherever it names the type.
type RecipientTo<Laws extends readonly PrivacyLaw[], Taking extends string> = {
  readonly [Key in keyof RecipientFields<Laws, Taking>]: RecipientFields<Laws, Taking>[Key];
};

type RecipientFields<Laws extends readonly PrivacyLaw[], Taking extends string> = Omit<
  RecipientIdentity,
  "kind"
> & {
  readonly kind: PerLaw<Laws, "kind">;
  // By the key alone: asking the mapped type for its keys reads it country by country again.
  readonly country: Alike<Laws> extends { readonly [Key in Taking]: infer Countries }
    ? Countries
    : never;
} & (Having<Laws, SafeguardTo<Taking>> extends readonly []
    ? {
        readonly safeguard?: NoSafeguard<"none: no law the app is under takes one for a recipient there">;
      }
    : { readonly safeguard: PerLaw<Laws, SafeguardTo<Taking>> });

// Under the GDPR alone `RecipientDeclaration` itself, so that the compiler names a declaration's
// faults by the type a reader knows.
type RecipientDeclarationUnder<Laws extends readonly PrivacyLaw[]> = Laws extends readonly ["gdpr"]
  ? RecipientDeclaration
  : RecipientByCountry<Laws>;

// An alias of its own, which the compiler prints in place of its members: a recipient under each
// group of countries of which the laws take the same.
type RecipientByCountry<Laws extends readonly PrivacyLaw[]> =
  | {
      readonly [Taking in TakenSomewhere<Laws>]: RecipientTo<Laws, Taking>;
    }[TakenSomewhere<Laws>]
  | Unwritable<Laws>;

// A recipient nothing declares, since none is in `never`, as the stores' own: it takes any safeguard,
// so that the compiler tells the recipients apart by `country` before it says what is wrong with the
// one given: `recipient-errors.test.ts` pins it. It has every field of the others, or none could be
// read of a recipient.
interface Unwritable<Laws extends readonly PrivacyLaw[]> extends Omit<RecipientIdentity, "kind"> {
  readonly kind: PerLaw<Laws, "kind">;
  readonly country: never;
  readonly safeguard?: string | { readonly [Key in Laws[number] | "otherwise"]?: unknown };
}

// What `Alike` has as its keys, behind a condition: the compiler reads the keys of a mapped type
// country by country wherever it meets them, in this file too, where the laws are not known yet.
type TakenSomewhere<Laws extends readonly PrivacyLaw[]> =
  Alike<Laws> extends infer Countries ? keyof Countries & string : never;

/**
 * `RecipientDeclaration` for the laws the project's `bounda.personal-data.ts` names, which is what
 * the generator's `Port.Recipient` is: its `kind` takes what those laws admit, alone and, under two
 * laws or more, one per law, under each law's name, where `otherwise` answers for the laws not named.
 * Its `safeguard` is alone under one law, and always one per law, never `otherwise`, under two or
 * more, since each rests on a contract or a rule of one law. A law is given a `safeguard` where it
 * takes one: in a country outside its territory that it does not take for adequate as a whole.
 * Under the GDPR alone it is `RecipientDeclaration`.
 */
export type AppRecipientDeclaration = RecipientDeclarationUnder<AppLaws>;

/**
 * A recipient one of the runtime's events names, to be told of it: the port, by
 * `"<aggregate or read model>.<port>"`, the implementation its data went through, by its file name,
 * and, of the categories it was disclosed, those the change touches. `retained` are those a
 * forgetting kept under an erasure exemption instead, restricted; `presumed` is `true` when the
 * disclosure is not recorded but cannot be ruled out, as for a recipient declared after the
 * person's data already existed.
 */
export interface NotifiedRecipient {
  readonly port: string;
  readonly implementation: string;
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  readonly retained: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  readonly presumed: boolean;
}

/**
 * What every handler of a recipient receives besides its event and its port.
 */
interface RecipientNoticeBase {
  /**
   * Of the categories disclosed to the recipient, those the change touches.
   */
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  /**
   * `true` when the disclosure is presumed rather than recorded.
   */
  readonly presumed: boolean;
  /**
   * The same on every automatic retry for this event and recipient, new when an operator retries
   * the dead letter.
   */
  readonly idempotencyKey: string;
  /**
   * Aborted when the handler runs out of time.
   */
  readonly signal: AbortSignal;
}

/**
 * The arguments of one of a recipient's handlers: the event, what of it concerns the recipient,
 * and the port itself, under its name.
 */
export type RecipientNoticeArgs<
  Event,
  Ports extends object,
  Extra extends object = Record<never, never>,
> = RecipientNoticeBase & { readonly event: Event } & Extra & Readonly<Ports>;

/**
 * `onPersonalDataForgotten`'s arguments: `retained` are the categories disclosed that a forgetting
 * kept under an erasure exemption, to restrict rather than erase.
 */
export type RecipientForgottenArgs<Ports extends object> = RecipientNoticeArgs<
  PersonalDataForgottenEvent,
  Ports,
  { readonly retained: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] }
>;

export type RecipientRestrictedArgs<Ports extends object> = RecipientNoticeArgs<
  ProcessingRestrictedEvent,
  Ports
>;

export type RecipientLiftAnnouncedArgs<Ports extends object> = RecipientNoticeArgs<
  ProcessingRestrictionLiftAnnouncedEvent,
  Ports
>;

export type RecipientLiftedArgs<Ports extends object> = RecipientNoticeArgs<
  ProcessingRestrictionLiftedEvent,
  Ports
>;

export type RecipientRedactedArgs<Ports extends object> = RecipientNoticeArgs<
  PersonalDataRedactedEvent,
  Ports
>;

/**
 * `onTenantForgotten`'s arguments: `categories` are every category disclosed to the recipient, and
 * `persons` lists, in pages, the ids of the persons whose data its port disclosed, as the store
 * recorded them: erase every one; with `presumed`, it may hold others' too.
 */
export type RecipientTenantForgottenArgs<Ports extends object> = RecipientNoticeArgs<
  TenantForgottenEvent,
  Ports,
  { readonly persons: () => AsyncIterable<string> }
>;

/**
 * The handlers the module of a port that sends personal data exports, by the event each tells its
 * recipient of.
 */
export const RECIPIENT_HANDLERS = {
  onPersonalDataForgotten: "PersonalDataForgotten",
  onProcessingRestricted: "ProcessingRestricted",
  onProcessingRestrictionLiftAnnounced: "ProcessingRestrictionLiftAnnounced",
  onProcessingRestrictionLifted: "ProcessingRestrictionLifted",
  onPersonalDataRedacted: "PersonalDataRedacted",
  onTenantForgotten: "TenantForgotten",
} as const;

export type RecipientHandlerName = keyof typeof RECIPIENT_HANDLERS;

/**
 * The shape of the module of a port that sends personal data, which the generated registry checks
 * it against: what it sends and one handler per event its recipient is told of.
 */
export type RecipientModule = {
  readonly sendsPersonalData: SendsPersonalData<string>;
} & { readonly [Name in RecipientHandlerName]: (args: never) => unknown };

type MissingHandler<Module> = {
  [Name in RecipientHandlerName]: Module extends {
    readonly [Key in Name]: (args: never) => unknown;
  }
    ? never
    : Name;
}[RecipientHandlerName];

// What keeps a call to a port from being recorded, and the path to it, `""` for the port itself:
// `sync`, a method that answers no promise, and `opaque`, a value whose methods run outside the port.
type Fault<Kind extends "sync" | "opaque", Path extends string = ""> = readonly [Kind, Path];

type KeyName<Key> = Key extends string | number ? `${Key}` : "[symbol]";

type At<Key, Found> =
  Found extends Fault<infer Kind, infer Path>
    ? Fault<Kind, Path extends "" ? KeyName<Key> : `${KeyName<Key>}.${Path}`>
    : never;

type SyncCall<Value> = Value extends (...args: never) => infer Result
  ? Result extends PromiseLike<unknown>
    ? never
    : Fault<"sync">
  : never;

type Primitive = string | number | bigint | boolean | symbol | null | undefined;

type Opaque =
  | PromiseLike<unknown>
  | (abstract new (
      ...args: never
    ) => unknown)
  | Date
  | RegExp
  | ReadonlyMap<unknown, unknown>
  | ReadonlySet<unknown>
  | ArrayBuffer
  | ArrayBufferView;

// Past the depth it reads, as in an interface that holds itself, none.
type PortFaults<Value, Level extends number = 10> = [Level] extends [never]
  ? never
  : 0 extends 1 & Value
    ? Fault<"sync">
    : Value extends Primitive
      ? never
      : Value extends Opaque
        ? Fault<"opaque">
        : Value extends readonly (infer Item)[]
          ? PortFaults<Item, Depth[Level]> | OwnFaults<Value, keyof [] | `${number}`, Level>
          : SyncCall<Value> | OwnFaults<Value, never, Level>;

type OwnFaults<Value, Inherited, Level extends number> = {
  [Key in Exclude<keyof Value, Inherited>]-?: At<Key, PortFaults<Value[Key], Depth[Level]>>;
}[Exclude<keyof Value, Inherited>];

type RecordsEveryCall<Name extends string, Found> = [Found] extends [never]
  ? true
  : Found extends Fault<infer Kind, infer Path>
    ? `Port ${Name} sends personal data, so ${Kind extends "sync"
        ? `${Path extends "" ? "it" : `its method ${Path}`} must return a promise`
        : `${Path extends "" ? "it" : `its ${Path}`} must be a method or plain data: no call to a promise, a class or a built-in object is recorded`}`
    : never;

/**
 * `true` when the port module `Module` of the port `Name`, whose interface is `Port`, sends no
 * personal data, or says what it sends and exports every handler, and every method of the port,
 * however deep in it, answers a promise, which the runtime awaits after recording what it
 * discloses, and the port holds nothing else but plain data; otherwise a message saying what to
 * change, which the generator's `.bounda/types.ts` fails to compile on.
 */
export type NotifiesRecipient<Name extends string, Module, Port> = Module extends {
  readonly sendsPersonalData: unknown;
}
  ? [MissingHandler<Module>] extends [never]
    ? RecordsEveryCall<Name, PortFaults<Port>>
    : `Port ${Name} sends personal data, so it exports ${MissingHandler<Module>}, which tells its recipient of ${(typeof RECIPIENT_HANDLERS)[MissingHandler<Module>]}`
  : true;

type UnknownField<Declared> = Declared extends unknown
  ? Extract<Exclude<keyof Declared, keyof RecipientDeclaration>, string>
  : never;

type Take<Laws extends readonly string[]> =
  `${Joined<Laws>} ${Laws extends readonly [string] ? "takes" : "take"}`;

// What a declaration says wrongly of the laws in its `kind` and its `safeguard`: under one law, a
// value given per law, and nothing else is read; under several, what `givenEachLaw` refuses at the
// start, a word a law does not admit, a safeguard no law takes there and one a law takes and is not
// given.
type UnderLawsFault<Declared, Laws extends readonly PrivacyLaw[]> = [
  SaleFault<Declared, Laws>,
] extends [never]
  ? EachLawFault<Declared, Laws>
  : SaleFault<Declared, Laws>;

// A kind the CCPA has and Bounda does not admit.
type SaleFault<Declared, Laws extends readonly PrivacyLaw[]> = "ccpa" extends Laws[number]
  ? Declared extends { readonly kind: infer Kind }
    ? Extract<
        Laws extends readonly [PrivacyLaw] ? Kind : Said<Kind, "ccpa", "kind">,
        CcpaUnadmittedKind
      > extends infer Sale extends string
      ? Sale extends unknown
        ? `recipient gives its kind "${Sale}", and ${typeof NO_SALE}`
        : never
      : never
    : never
  : never;

type EachLawFault<Declared, Laws extends readonly PrivacyLaw[]> = Declared extends {
  readonly country: infer Country extends CountryCode;
}
  ? Laws extends readonly [PrivacyLaw]
    ?
        | (Declared extends { readonly kind: infer Kind }
            ? PerLawFault<"recipient", "kind", Kind, Laws>
            : never)
        | (Declared extends { readonly safeguard: infer Given }
            ? PerLawFault<"recipient", SafeguardTo, Given, Laws>
            : never)
    :
        | (Declared extends { readonly kind: infer Kind }
            ? PerLawFault<"recipient", "kind", Kind, Laws> | SoleKindFault<Kind, Laws>
            : never)
        | (Declared extends { readonly safeguard: infer Given }
            ? [Given] extends [undefined]
              ? Ungiven<Laws, Country>
              : Having<Laws, SafeguardTo<Transfers<Laws, Country>>> extends readonly []
                ? `no law the app is under takes a safeguard in ${Country}, so recipient takes none: remove it`
                : PerLawFault<
                    "recipient",
                    SafeguardTo<Transfers<Laws, Country>>,
                    Given,
                    Laws,
                    `takes none in ${Country}`
                  >
            : Ungiven<Laws, Country>)
  : never;

// A kind given alone that the one law answering for it does not admit.
type SoleKindFault<Value, Laws extends readonly PrivacyLaw[]> =
  Having<Laws, "kind"> extends readonly [infer Law extends PrivacyLaw]
    ? NeedingNames<[Law], "kind"> extends readonly [string]
      ? never
      : IsPerLaw<"kind", Value, Laws> extends true
        ? never
        : Value extends Admits<Law, "kind">
          ? never
          : `recipient gives its kind${Quoted<Value>}, which ${Law} does not admit`
    : never;

type Ungiven<Laws extends readonly PrivacyLaw[], Country extends CountryCode> =
  Having<Laws, SafeguardTo<Transfers<Laws, Country>>> extends infer Has extends readonly [
    string,
    ...string[],
  ]
    ? `recipient gives no safeguard, and ${Take<Has>} one in ${Country}: give ${Has extends readonly [string] ? "it" : "each"} the safeguard the transfer rests on`
    : never;

type OtherSafeguards = `"standard-contractual-clauses" or another of articles 46 to 49`;

// What the country of a declaration that is no `RecipientDeclaration` asks of its safeguard, when
// that is what is wrong with it.
type TransferFault<Declared> = Declared extends { readonly country: infer Country }
  ? Country extends EeaCountry
    ? Declared extends { readonly safeguard: unknown }
      ? `${Country} is in the European Economic Area, so recipient takes no safeguard: remove it`
      : never
    : Country extends AdequateCountry
      ? Declared extends { readonly safeguard: unknown }
        ? `an adequacy decision covers ${Country} whole, so recipient takes no safeguard: remove it`
        : never
      : Country extends PartiallyAdequateCountry
        ? Declared extends {
            readonly safeguard:
              | PartialSafeguard<Country>
              | Exclude<TransferSafeguard, PartialSafeguard>;
          }
          ? never
          : `${Country} takes safeguard "${PartialSafeguard<Country>}" when its adequacy decision covers the recipient, or ${OtherSafeguards}`
        : Country extends CountryCode
          ? Declared extends { readonly safeguard: Exclude<TransferSafeguard, PartialSafeguard> }
            ? never
            : `no adequacy decision covers ${Country}, so recipient takes a safeguard: ${OtherSafeguards}`
          : never
  : never;

// What the UK GDPR takes in a country it asks a safeguard in.
type UkSafeguardAdvice<Country> = Country extends UkPartiallyAdequateCountry
  ? `"${UkPartialSafeguard<Country>}" when its adequacy decision covers the recipient, or "idta" or another of articles 46 to 49`
  : `"idta" or another of articles 46 to 49`;

// What the FADP does.
type FadpSafeguardAdvice<Country> = Country extends FadpPartiallyAdequateCountry
  ? `"${FadpPartialSafeguard<Country>}" when its adequacy decision covers the recipient, or "recognised-standard-clauses" or another of articles 16 and 17`
  : `"recognised-standard-clauses" or another of articles 16 and 17`;

type SafeguardAdvice<Law extends PrivacyLaw, Country> = Law extends "fadp"
  ? FadpSafeguardAdvice<Country>
  : Law extends "lgpd"
    ? `"brazilian-standard-clauses" or another of article 33`
    : UkSafeguardAdvice<Country>;

// As `TransferFault`, under one law other than the GDPR.
type SoleTransferFault<Declared, Laws extends readonly PrivacyLaw[]> = Declared extends {
  readonly country: infer Country extends CountryCode;
}
  ? Declared extends { readonly safeguard: infer Given }
    ? Having<Laws, SafeguardTo<Transfers<Laws, Country>>> extends readonly []
      ? `${Laws[number]} takes no safeguard in ${Country}, so recipient takes none: remove it`
      : Given extends Admits<Laws[number], SafeguardTo<Transfers<Laws, Country>>>
        ? never
        : `recipient gives its safeguard${Quoted<Given>}, which ${Laws[number]} does not admit in ${Country}: give ${SafeguardAdvice<Laws[number], Country>}`
    : [Ungiven<Laws, Country>] extends [never]
      ? never
      : `recipient gives no safeguard, and ${Laws[number]} takes one in ${Country}: give ${SafeguardAdvice<Laws[number], Country>}`
  : never;

type TransferFaultUnder<Declared, Laws extends readonly PrivacyLaw[]> = Laws extends readonly [
  "gdpr",
]
  ? TransferFault<Declared>
  : Laws extends readonly [PrivacyLaw]
    ? SoleTransferFault<Declared, Laws>
    : never;

/**
 * `true` when the module `Module` of `Name`, an implementation of a port that sends personal data
 * by `"<aggregate or read model>.<port>.<implementation>"`, says who receives it and nothing else,
 * or `null` for nobody, as the laws the project registers take it; otherwise a message saying what
 * to change, which the generator's `.bounda/types.ts` fails to compile on.
 */
export type NamesRecipient<Name extends string, Module> = Module extends {
  readonly recipient: infer Declared;
}
  ? // First, since a value per law that names a law too many still fits the declaration's type.
    [UnderLawsFault<Declared, AppLaws>] extends [never]
    ? [Declared] extends [AppRecipientDeclaration | null]
      ? [UnknownField<Declared>] extends [never]
        ? true
        : `Implementation ${Name}: recipient has no field ${UnknownField<Declared>}; type it with satisfies Port.Recipient`
      : [TransferFaultUnder<Declared, AppLaws>] extends [never]
        ? `Implementation ${Name}: recipient does not say who receives the data; type it with satisfies Port.Recipient`
        : `Implementation ${Name}: ${TransferFaultUnder<Declared, AppLaws>}`
    : `Implementation ${Name}: ${OneOf<UnderLawsFault<Declared, AppLaws>>}`
  : `Implementation ${Name} is of a port that sends personal data, so it exports recipient: who receives it, or null when nothing leaves the app through it`;

/**
 * What the GDPR says of a recipient: who it is to the controller, and the transfer sending it data
 * is when its country is outside the European Economic Area, `null` inside it.
 */
export interface GdprRecipient {
  readonly kind: RecipientKind;
  readonly transfer: RecipientTransfer | null;
}

type SaidOfRecipient = { readonly [Law in PrivacyLaw]?: LawStatements[Law]["recipient"] };

/**
 * What each law the app declared when it disclosed data says of the recipient, by the law's name,
 * kept as it was then. A law the disclosure does not name is one the app declared after it; one
 * whose `transfer` is `null` found no transfer in it.
 */
export interface RecipientLaws extends SaidOfRecipient {}

/**
 * What each law the tenant is under says of a recipient as its declaration reads now, by the law's
 * name: under two laws of the app's or more, one the tenant is not under is missing.
 */
export type DeclaredRecipientLaws<Law extends PrivacyLaw = never> = AppLawStatements<
  "recipient",
  Law
>;

interface ListedRecipient<Law extends PrivacyLaw> {
  /**
   * The port, by `"<aggregate or read model>.<port>"`.
   */
  readonly port: string;
  /**
   * The implementation of the port the data went to, or may go to, by its file name.
   */
  readonly implementation: string;
  readonly name: string;
  readonly country: CountryCode;
  /**
   * Each category concerned, with what each law the app declares says of it.
   */
  readonly categories: readonly {
    readonly name: PersonalCategoryName | RetiredPersonalCategoryName;
    readonly laws: AppLawStatements<"recipientCategory", Law>;
  }[];
  /**
   * `false` for a recipient whose port or implementation the app no longer has, kept since data
   * went to it.
   */
  readonly declared: boolean;
}

/**
 * A recipient a run handed data of the person: what each law said of it as recorded with the
 * disclosure, kept as it was, so a recipient comes once under each transfer its disclosures were
 * recorded with, and when the first and the last one were recorded, as ISO timestamps.
 */
export interface DisclosedPersonRecipient<Law extends PrivacyLaw = never>
  extends ListedRecipient<Law> {
  readonly status: "disclosed";
  readonly laws: Pick<RecipientLaws, ToldLaw<Law>>;
  readonly firstDisclosedAt: string;
  readonly lastDisclosedAt: string;
}

/**
 * A recipient no disclosure was recorded to: `presumed` when one cannot be ruled out, as for a
 * recipient declared after the data already existed, and `declared` when the implementation chosen
 * may receive data of a category the person has. What each law says of it is what the declaration
 * reads now.
 */
export interface UndisclosedPersonRecipient<Law extends PrivacyLaw = never>
  extends ListedRecipient<Law> {
  readonly status: "presumed" | "declared";
  readonly laws: DeclaredRecipientLaws<Law>;
  readonly firstDisclosedAt: null;
  readonly lastDisclosedAt: null;
}

/**
 * One recipient a person's data went to, or may go to, as the export and `recipientsOf` list it:
 * article 15(1)(c) and the last sentence of article 19. Its `status` says which, and with it
 * whether every law the tenant is under answers in `laws`; in an export, every law of `Law`, those
 * it was asked under.
 */
export type PersonRecipient<Law extends PrivacyLaw = never> =
  DisclosedPersonRecipient<Law> | UndisclosedPersonRecipient<Law>;
