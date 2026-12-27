import type { DEFAULT_PERSONAL_CATEGORY } from "../adapter/storage/personal-key-store.ts";
import type { DurationInput, RetentionInput } from "../contracts/duration.ts";
import type {
  AppPersonalCategory,
  AppRegistry,
  AppRetiredPersonalCategory,
} from "../register/index.ts";
import type { CcpaErasureExemption, CcpaSensitiveKind } from "./ccpa.ts";
import type { FadpErasureExemption } from "./fadp.ts";
import type { PersonalDataLaws, PrivacyLaw } from "./law.ts";
import type { LgpdErasureExemption, LgpdSensitiveKind } from "./lgpd.ts";
import type {
  Admits,
  Among,
  AnsweredBy,
  AskedField,
  AskingBasis,
  AskingGround,
  AskingSpecial,
  ButOwnName,
  CategoryField,
  ConditionForBasis,
  DecisionField,
  Demanding,
  Described,
  GroundGiven,
  Having,
  Joined,
  Lacking,
  LawField,
  Listed,
  MayLeave,
  NeedingNames,
  NormField,
  NormsOf,
  OrOtherwise,
  OwnNameAsked,
  OwnNameOnly,
  PerLaw,
  RESTS_ON_ONE_LAW,
  Said,
  Sharing,
  SpecialKindTo,
  UndisclosedKindTo,
  Written,
} from "./per-law.ts";
import type {
  CriminalDataKind,
  PersonalDataKind,
  SpecialCategoryKind,
} from "./personal-data-kind.ts";
import type { NoSafeguard } from "./recipient.ts";
import type {
  RecognisedLegitimateInterest,
  SCHEDULE_1_PART_2,
  UkSubstantialPublicInterest,
} from "./uk-gdpr.ts";

/**
 * The lawful basis of processing a category of personal data, as article 6(1) of the GDPR names
 * them. `legal-obligation` and `public-task` keep a category past `forget` for its retention,
 * restricted, since erasure does not apply to what a legal obligation or a task in the public
 * interest needs (article 17(3)(b)); nothing keeps a category on `consent`, which a withdrawal
 * leaves without a basis.
 */
export type LegalBasis =
  | "consent"
  | "contract"
  | "legal-obligation"
  | "vital-interests"
  | "public-task"
  | "legitimate-interests";

/**
 * Every lawful basis, in the order of article 6(1).
 */
export const LEGAL_BASES: readonly LegalBasis[] = [
  "consent",
  "contract",
  "legal-obligation",
  "vital-interests",
  "public-task",
  "legitimate-interests",
];

/**
 * Where data of a category comes from, as article 15(1)(g) asks the person be told of data not
 * collected from them: the person themselves (`"data-subject"`), what the app works out from other
 * data of theirs (`"derived"`), or a source by its name, a `third-party` or a `public` one.
 */
export type PersonalDataSource =
  | "data-subject"
  | "derived"
  | { readonly kind: "third-party" | "public"; readonly name: string };

/**
 * The condition of article 9(2) that lifts the prohibition on processing special categories, by
 * its point: the person's `explicit-consent` (a); obligations and rights of
 * `employment-and-social-protection` law (b); the `vital-interests` of a person who cannot consent
 * (c); a `not-for-profit-body` with a political, philosophical, religious or trade-union aim, about
 * its members (d); data the person `made-public` manifestly (e); `legal-claims` and courts (f); a
 * `substantial-public-interest` under law (g); `health-or-social-care`, medicine and the assessment
 * of working capacity (h); `public-health` (i); and `archiving-research-or-statistics` under
 * article 89(1) (j). Explicit consent can be withdrawn, as consent can (article 7(3)), and makes
 * the data portable (article 20(1)(a)).
 */
export type SpecialCategoryCondition =
  | "explicit-consent"
  | "employment-and-social-protection"
  | "vital-interests"
  | "not-for-profit-body"
  | "made-public"
  | "legal-claims"
  | "substantial-public-interest"
  | "health-or-social-care"
  | "public-health"
  | "archiving-research-or-statistics";

/**
 * Every condition, in the order of article 9(2), from (a) to (j).
 */
export const SPECIAL_CATEGORY_CONDITIONS: readonly SpecialCategoryCondition[] = [
  "explicit-consent",
  "employment-and-social-protection",
  "vital-interests",
  "not-for-profit-body",
  "made-public",
  "legal-claims",
  "substantial-public-interest",
  "health-or-social-care",
  "public-health",
  "archiving-research-or-statistics",
];

/**
 * What a category declares when its `holds` names a kind article 9(1) calls special: the condition
 * of article 9(2) it is processed on, besides its basis of article 6.
 */
export interface SpecialCategoryData {
  readonly condition: SpecialCategoryCondition;
}

/**
 * What allows processing personal data relating to criminal convictions and offences or related
 * security measures, as article 10 names it: the control of an `official-authority`, or a `law`
 * of the Union or of a Member State that provides appropriate safeguards.
 */
export type CriminalDataAuthority = "official-authority" | "law";

/**
 * Every authority, in the order of article 10.
 */
export const CRIMINAL_DATA_AUTHORITIES: readonly CriminalDataAuthority[] = [
  "official-authority",
  "law",
];

/**
 * What a category declares when its `holds` names `criminal-records`, data relating to criminal
 * convictions and offences or related security measures (article 10): the authority it is
 * processed under, besides its basis of article 6.
 */
export interface CriminalOffenceData {
  readonly authority: CriminalDataAuthority;
}

/**
 * A purpose some law has rules of its own for, as a category declares it in `processedFor`. The GDPR:
 * `direct-marketing`, which the person may object to at any time, and which then stops, with
 * nothing weighed (article 21(2) and (3)); and the purposes of article 89(1),
 * `archiving-in-the-public-interest`, `scientific-or-historical-research` and `statistics`, which
 * an erasure may spare (article 17(3)(d)) and, but for archiving, the person may object to on
 * grounds of their particular situation unless the category is on `public-task` (article 21(6)).
 * The CCPA of California: `inferring-characteristics` about the person, which gives them a right to
 * limit it where the data is sensitive (section 1798.121), and which is refused of such data under it,
 * since Bounda has no way for that yet.
 */
export type SpecificPurpose =
  | "direct-marketing"
  | "archiving-in-the-public-interest"
  | "scientific-or-historical-research"
  | "statistics"
  | "inferring-characteristics";

/**
 * Every specific purpose: direct marketing, those of article 89(1) in its order, then inferring
 * characteristics.
 */
export const SPECIFIC_PURPOSES: readonly SpecificPurpose[] = [
  "direct-marketing",
  "archiving-in-the-public-interest",
  "scientific-or-historical-research",
  "statistics",
  "inferring-characteristics",
];

/**
 * Why erasure does not apply to a category, as article 17(3) of the GDPR names the exemptions a
 * category's declaration can carry: a `legal-obligation` or a `public-task`, its basis (b);
 * `public-health`, its special data on `public-health`, or on `health-or-social-care` when it
 * declares it (c); `archiving-research-or-statistics`, when it declares it (d); and `legal-claims`,
 * its special data on `legal-claims`, or under the UK GDPR its criminal data (e). A category with one outlives `forget` for its retention,
 * restricted; none applies on `consent`.
 */
export type ErasureExemption =
  | "legal-obligation"
  | "public-task"
  | "public-health"
  | "archiving-research-or-statistics"
  | "legal-claims";

/**
 * Every exemption, in the order of article 17(3).
 */
export const ERASURE_EXEMPTIONS: readonly ErasureExemption[] = [
  "legal-obligation",
  "public-task",
  "public-health",
  "archiving-research-or-statistics",
  "legal-claims",
];

/**
 * An exemption of article 17(3) a category claims itself, since it holds only to the extent its
 * own conditions do, which the declaration cannot show otherwise: `public-health`, for special
 * data on `health-or-social-care` processed for reasons of public interest in the area of public
 * health (c), which data on `public-health` has without saying it;
 * `archiving-research-or-statistics`, for a category processed for a purpose of article 89(1)
 * whose objectives erasure would render impossible or seriously impair (d).
 */
export type DeclaredErasureExemption = "public-health" | "archiving-research-or-statistics";

// What a category declares whatever it holds, each value of a law's vocabulary alone.
interface DeclaredCategory {
  readonly basis: LegalBasis;
  readonly retention: RetentionInput;
  /**
   * Why it is processed, in words for the person: article 15(1)(a). At least one.
   */
  readonly purposes: readonly [string, ...string[]];
  /**
   * Where it comes from: article 15(1)(g). At least one.
   */
  readonly sources: readonly [PersonalDataSource, ...PersonalDataSource[]];
  readonly special?: SpecialCategoryData;
  readonly criminal?: CriminalOffenceData;
  /**
   * The purposes among `purposes` a law has rules of its own for, which decide the objections
   * the person has: at least one when given, and one of article 89(1) for special data on
   * `archiving-research-or-statistics`. A category for `direct-marketing` holds what is processed
   * for it alone, since objecting forgets it.
   */
  readonly processedFor?: readonly [SpecificPurpose, ...SpecificPurpose[]];
  /**
   * An exemption of article 17(3) the category claims beyond those its basis and condition carry:
   * `public-health` on special data on `health-or-social-care` or `public-health`,
   * `archiving-research-or-statistics` with a purpose of article 89(1). Never on `consent`.
   */
  readonly erasureExemption?: DeclaredErasureExemption;
  /**
   * Retires the category: no field, call or decision names it any more, while what was marked in
   * it before stays under its retention and exemptions, never forgotten at once, and the exports
   * say it is retired. A category the store recorded, by a key or by any write that named it, as a
   * restriction, a forgetting or a recipient's declaration does, is never dropped from
   * `bounda.personal-data.ts`, which refuses the start: it is retired instead, and stays so.
   */
  readonly retired?: true;
}

// `DeclaredCategory` as `bounda.personal-data.ts` gives it under `Laws`: each value of a law's
// vocabulary alone or one per law.
type DeclaredCategoryUnder<Laws extends readonly PrivacyLaw[]> = {
  readonly [Key in keyof DeclaredCategory]: Key extends CategoryField
    ? PerLaw<Laws, Key>
    : DeclaredCategory[Key];
};

type Baseless<Laws extends readonly PrivacyLaw[]> = Omit<DeclaredCategoryUnder<Laws>, "basis"> &
  Partial<Pick<DeclaredCategoryUnder<Laws>, "basis">>;

// The same, its `basis` left out where no law asks for one.
type CategoryGiven<Laws extends readonly PrivacyLaw[]> =
  Demanding<Having<Laws, "basis">, "basis"> extends readonly []
    ? Baseless<Laws>
    : DeclaredCategoryUnder<Laws>;

// Present, whatever it is: what it may be is `DeclaredCategory`'s to say, and a union said twice
// makes the compiler cross its members.
type Given = NonNullable<unknown>;

interface WithSpecial {
  readonly special: Given;
}

interface WithCriminal {
  readonly criminal: Given;
}

interface WithSpecialAndCriminal extends WithSpecial, WithCriminal {}

type KindNeitherSpecialNorCriminal = Exclude<
  PersonalDataKind,
  SpecialCategoryKind | CriminalDataKind
>;
type KindNotCriminal = Exclude<PersonalDataKind, CriminalDataKind>;
type KindNotSpecial = Exclude<PersonalDataKind, SpecialCategoryKind>;

interface HoldsAny {
  /**
   * What kinds of personal data it contains, whichever law the app is under: each law deduces from
   * them what is sensitive for it. `[]` says none of those `PersonalDataKind` names.
   */
  readonly holds: readonly PersonalDataKind[];
}

interface HoldsNeither {
  readonly holds: readonly KindNeitherSpecialNorCriminal[];
}

interface HoldsNoCriminal {
  readonly holds: readonly KindNotCriminal[];
}

interface HoldsNoSpecial {
  readonly holds: readonly KindNotSpecial[];
}

/**
 * A category of personal data as `bounda.personal-data.ts` declares it: what it `holds`, on which
 * basis it is processed, and for how long after the person's last activity it is kept, after which
 * the runtime forgets it, as `forget(person, { categories })` does, with `reason: "retention"`: a
 * duration string or milliseconds, as the configuration's durations, or whole calendar months or
 * years, `"6y"`, which end on the same day of the month, or at the end of the month's last day
 * when it has no such day. `purposes` and `sources` are what the person's export tells them of it.
 * One whose `holds` names a kind of `SpecialCategoryKind` (article 9) must give `special`, its
 * condition, and one that holds `criminal-records` (article 10) must give `criminal`, its
 * authority, which the export and the record of processing state too. A category an exemption
 * of article 17(3) keeps past a forgetting cannot rest its special data on `explicit-consent`,
 * which a withdrawal ends, nor be processed for `direct-marketing`, which an objection ends.
 */
// The compiler explains a category it refuses by the last member, sorted by name, whose `holds` the
// category's fits, so the names and the number of parts of each decide what its message says is
// missing: `personal-data-errors.test.ts` pins it.
export type PersonalDataCategory =
  | (DeclaredCategory & HoldsNeither)
  | (DeclaredCategory & HoldsAny & WithSpecialAndCriminal)
  | (DeclaredCategory & HoldsNoCriminal & WithSpecial)
  | (DeclaredCategory & HoldsNoSpecial & WithCriminal);

// The laws among `Law` that ask for a basis or a condition otherwise than the GDPR: for a condition
// on other kinds of data, or for no basis beside it.
type AskingItsOwnWay<Law extends PrivacyLaw> = Law extends unknown
  ? [ConditionForBasis<Law>] extends [never]
    ? [SpecialCategoryKind, SpecialKindTo<Law>] extends [SpecialKindTo<Law>, SpecialCategoryKind]
      ? never
      : Law
    : Law
  : never;

// Every list of laws among `Laws`, in their order.
type Lists<
  Laws extends readonly PrivacyLaw[],
  Picked extends readonly PrivacyLaw[] = [],
> = Laws extends readonly [
  infer Law extends PrivacyLaw,
  ...infer More extends readonly PrivacyLaw[],
]
  ? Lists<More, [...Picked, Law]> | Lists<More, Picked>
  : Picked;

// The kinds a category may hold where no law of `Laws` but those of `Asking` asks for its `special`.
type KindsFor<Laws extends readonly PrivacyLaw[], Asking extends readonly PrivacyLaw[]> = Exclude<
  PersonalDataKind,
  SpecialKindTo<Exclude<Laws[number], Asking[number]>>
>;

// A category for each list of laws that may be, by what a category holds, those that ask for its
// `special`, with its `criminal` and without.
type CategoryByAsking<
  Laws extends readonly PrivacyLaw[],
  Asking extends readonly PrivacyLaw[] = Lists<Having<Laws, "special">>,
> = Asking extends unknown
  ? AskingSpecial<Laws, KindsFor<Laws, Asking>> extends Asking
    ? Having<Laws, "criminal"> extends readonly []
      ? PersonalDataCategoryAsked<Lacks<Laws, Asking>, Laws, Asking> &
          HoldsOnly<KindsFor<Laws, Asking>>
      :
          | (PersonalDataCategoryAsked<Lacks<Laws, Asking>, Laws, Asking> &
              HoldsOnly<Exclude<KindsFor<Laws, Asking>, CriminalDataKind>>)
          | (PersonalDataCategoryAsked<Lacks<Laws, Asking, []>, Laws, Asking, WithCriminal> &
              HoldsOnly<KindsFor<Laws, Asking>>)
    : never
  : never;

// How much of what the laws may ask for a category is not asked: the laws that ask for no `special`,
// and its `criminal`.
type Lacks<
  Laws extends readonly PrivacyLaw[],
  Asking extends readonly PrivacyLaw[],
  Criminal extends readonly unknown[] = [CriminalDataKind],
> = `${[
  ...Among<Having<Laws, "special">, Exclude<Laws[number], Asking[number]>>,
  ...Criminal,
]["length"] &
  number}`;

// What a category gives whose `special` the laws of `Asking` ask for. The compiler explains a category
// it refuses by the last of these beside whose kinds go what it holds, which it sorts by `_Lacks`:
// the one that asks the least.
type PersonalDataCategoryAsked<
  _Lacks extends string,
  Laws extends readonly PrivacyLaw[],
  Asking extends readonly PrivacyLaw[],
  Criminal = unknown,
  Whole = SpecialGiven<Laws, Asking> & Criminal,
> = { readonly [Key in keyof Whole]: Whole[Key] };

type SpecialGiven<
  Laws extends readonly PrivacyLaw[],
  Asking extends readonly PrivacyLaw[],
> = Asking extends readonly []
  ? Omit<DeclaredCategoryUnder<Laws>, "basis"> & BasisBeside<Laws, Having<Laws, "basis">>
  : Omit<DeclaredCategoryUnder<Laws>, "basis" | "special"> &
      BasisBeside<Laws, AskingBasis<Laws, Asking[number]>> & {
        readonly special: AnsweredBy<Laws, Asking, "special">;
      };

// A category's `basis` where the laws of `Asking` alone ask for it.
type BasisBeside<Laws extends readonly PrivacyLaw[], Asking extends readonly PrivacyLaw[]> =
  Having<Laws, "basis"> extends readonly []
    ? Pick<CategoryGiven<Laws>, "basis">
    : Asking extends readonly []
      ? { readonly basis?: NoSafeguard<"none: the condition in special stands in for it"> }
      : Demanding<Asking, "basis"> extends readonly []
        ? { readonly basis?: BasisOf<Laws, Asking> }
        : { readonly basis: BasisOf<Laws, Asking> };

// Under one law the second member, which takes nothing, keeps the compiler from telling a category by
// the word its basis is, which would hold one that takes no basis to the kinds of one that does.
type BasisOf<Laws extends readonly PrivacyLaw[], Asking extends readonly PrivacyLaw[]> =
  AnsweredBy<Laws, Asking, "basis"> extends infer Basis
    ? Laws extends readonly [PrivacyLaw]
      ? Basis | NoSafeguard<"none where the condition in special stands in for it">
      : Basis
    : never;

interface HoldsOnly<Kind extends PersonalDataKind> {
  readonly holds: readonly Kind[];
}

// `PersonalDataCategory` as `bounda.personal-data.ts` gives it under `Laws`.
type PersonalDataCategoryUnder<Laws extends readonly PrivacyLaw[]> = [
  ...Having<Laws, "special">,
  ...Having<Laws, "criminal">,
] extends readonly []
  ? CategoryGiven<Laws> & HoldsAny
  : Having<Laws, "criminal"> extends readonly []
    ? CategoryByAsking<Laws>
    : [AskingItsOwnWay<Having<Laws, "special">[number]>] extends [never]
      ? CategoryAskedAsByGdpr<Laws>
      : CategoryByAsking<Laws>;

type CategoryAskedAsByGdpr<Laws extends readonly PrivacyLaw[]> =
  | (CategoryGiven<Laws> & HoldsNeither)
  | (CategoryGiven<Laws> & HoldsAny & WithSpecialAndCriminal)
  | (CategoryGiven<Laws> & HoldsNoCriminal & WithSpecial)
  | (CategoryGiven<Laws> & HoldsNoSpecial & WithCriminal);

// Never what a category is: a `holds` of a unit type among the members is what makes the compiler
// pick by it the one to explain a refused category by. None of the rest may be left out, which would
// make it pick by those too.
type NoCategory = { readonly [Key in keyof DeclaredCategory]-?: never } & {
  readonly holds: undefined;
};

/**
 * What allows a decision based solely on automated processing, as article 22(2) names the
 * exceptions: it is needed for a `contract` with the person, authorised by `law`, or based on
 * their `explicit-consent`. On a contract or consent the person may ask for a human to step in
 * (article 22(3)), which the export tells them.
 */
export type AutomatedDecisionGround = "contract" | "law" | "explicit-consent";

/**
 * Every ground, in the order of article 22(2).
 */
export const AUTOMATED_DECISION_GROUNDS: readonly AutomatedDecisionGround[] = [
  "contract",
  "law",
  "explicit-consent",
];

// The words of the GDPR's that rest on a rule of Union or Member State law the controller answers
// for, by the field that gives them: what article 6(3) asks of a basis, points (b) and (g) to (j) of
// article 9(2) of a condition, and article 22(2)(b) of a ground.
export const GDPR_NORMS = {
  basis: ["legal-obligation", "public-task"],
  special: [
    "employment-and-social-protection",
    "substantial-public-interest",
    "health-or-social-care",
    "public-health",
    "archiving-research-or-statistics",
  ],
  ground: ["law"],
} as const;

/**
 * A decision the app makes about a person by automated means alone, with legal or similarly
 * significant effects for them, profiling included, as article 22(1) means it: on which
 * categories of their data, meaningful information about its `logic`, its `significance` and its
 * envisaged `consequences` for the person, as article 15(1)(h) asks them be told, whether it
 * profiles them, and its `ground`. A decision on a category that holds special categories of data
 * is allowed only when that category's condition is `explicit-consent` or
 * `substantial-public-interest`, and must say its `measures` (article 22(4)).
 */
export interface AutomatedDecision<Category extends string = PersonalCategoryName> {
  readonly categories: readonly [Category, ...Category[]];
  readonly logic: string;
  readonly significance: string;
  readonly consequences: string;
  readonly profiling: boolean;
  readonly ground: AutomatedDecisionGround;
  /**
   * The suitable measures that safeguard the person's rights, freedoms and legitimate interests,
   * in words for them: required on special categories of data (article 22(4)).
   */
  readonly measures?: string;
}

/**
 * What `bounda.personal-data.ts` exports as `automatedDecisions`: each decision by a name of the
 * app's, `{}` for an app that makes none.
 */
export type AutomatedDecisions<Category extends string = PersonalCategoryName> = Readonly<
  Record<string, AutomatedDecision<Category>>
>;

// `AutomatedDecision` as `bounda.personal-data.ts` gives it under `Laws`: its `ground` alone or
// one per law, and left out where every law that takes one of every decision lets it be.
type AutomatedDecisionUnder<Category extends string, Laws extends readonly PrivacyLaw[]> =
  Having<Laws, "about"> extends readonly []
    ? DecisionWithGround<Category, Laws>
    : {
        readonly [Key in keyof (DecisionWithGround<Category, Laws> &
          DecisionAbout<Laws>)]: (DecisionWithGround<Category, Laws> & DecisionAbout<Laws>)[Key];
      };

interface DecisionAbout<Laws extends readonly PrivacyLaw[]> {
  readonly about: PerLaw<Laws, "about">;
}

type DecisionWithGround<Category extends string, Laws extends readonly PrivacyLaw[]> =
  Demanding<AskingGround<Laws>, "ground"> extends readonly []
    ? {
        readonly [Key in keyof Groundless<Category, Laws>]: Groundless<Category, Laws>[Key];
      }
    : {
        readonly [Key in keyof AutomatedDecision<Category>]: Key extends "ground"
          ? GroundGiven<Laws>
          : AutomatedDecision<Category>[Key];
      };

type Groundless<Category extends string, Laws extends readonly PrivacyLaw[]> = Omit<
  AutomatedDecision<Category>,
  "ground"
> & { readonly ground?: GroundGiven<Laws> };

// Under the GDPR alone `AutomatedDecisions` itself, as `CategoriesUnder`.
type AutomatedDecisionsUnder<
  Laws extends readonly PrivacyLaw[],
  Category extends string = PersonalCategoryName,
> = Laws extends readonly ["gdpr"]
  ? AutomatedDecisions<Category>
  : Readonly<Record<string, AutomatedDecisionUnder<Category, Laws>>>;

/**
 * What `bounda.personal-data.ts` exports as `categories`: each category by its name, which
 * `personal(schema, { category })` and `.personal({ category })` take. `default` is the category
 * of a field marked without one, and cannot be declared.
 */
export type PersonalDataCategories = Readonly<Record<string, PersonalDataCategory | NoCategory>>;

// Under the GDPR alone `PersonalDataCategories` itself, whose values are the GDPR's, so that the
// compiler names a declaration's faults by the types a reader knows.
type CategoriesUnder<Laws extends readonly PrivacyLaw[]> = Laws extends readonly ["gdpr"]
  ? PersonalDataCategories
  : Readonly<Record<string, PersonalDataCategoryUnder<Laws> | NoCategory>>;

// The laws the module declares, the GDPR alone where its type does not say them.
type LawsOf<Module> = Module extends { readonly laws: infer Laws extends readonly PrivacyLaw[] }
  ? number extends Laws["length"]
    ? ["gdpr"]
    : Laws
  : ["gdpr"];

/**
 * The privacy laws `Module`, the module `bounda.personal-data.ts` is, exports as `laws`, in its
 * order, which the generator registers as the project's: the GDPR alone for a module that exports
 * none, or laws whose type does not say which they are.
 */
export type PersonalDataLawsOf<Module> = LawsOf<Module>;

/**
 * `PersonalDataCategories` for the module `bounda.personal-data.ts` is, which is what the
 * generator's `PersonalData.Categories` is: `basis`, `special`, `criminal` and `erasureExemption`
 * take what the laws it exports as `laws` admit: alone and, under two laws or more, one per law,
 * under each law's name, as what rests on a rule of one law, such as `legal-obligation`, always is.
 * Under the GDPR alone it is `PersonalDataCategories`, and so it is for a
 * module that exports no laws, or laws whose type does not say which they are.
 */
export type PersonalDataCategoriesOf<Module> = CategoriesUnder<LawsOf<Module>>;

/**
 * `AutomatedDecisions` for the module `bounda.personal-data.ts` is, which is what the generator's
 * `PersonalData.AutomatedDecisions` is: `ground` takes what the laws it exports as `laws` admit,
 * alone and, under two laws or more, one per law, as `PersonalDataCategoriesOf` says of a
 * category.
 */
export type AutomatedDecisionsOf<
  Module,
  Category extends string = PersonalCategoryName,
> = AutomatedDecisionsUnder<LawsOf<Module>, Category>;

// What a category and a decision give whichever laws the app is under. What those laws have a say on
// is theirs to check, and nobody's here: a word of one law is none of another.
type CategoryUnderSomeLaws = Omit<DeclaredCategory, CategoryField> &
  HoldsAny & { readonly [Field in CategoryField]?: unknown };

type DecisionUnderSomeLaws = Omit<AutomatedDecision<string>, "ground"> & {
  readonly [Field in DecisionField]?: unknown;
};

/**
 * `bounda.personal-data.ts`, whichever laws it names: what those laws ask of each category and
 * decision is `PersonalDataCategoriesOf`'s and `AutomatedDecisionsOf`'s to say.
 */
// Told once for every law rather than for each list of `PersonalDataLaws`, whose number grows as the
// factorial of the laws: every app's registry is checked against it.
export interface PersonalDataModule {
  readonly laws: PersonalDataLaws;
  readonly categories: Readonly<Record<string, CategoryUnderSomeLaws | NoCategory>>;
  readonly automatedDecisions: Readonly<Record<string, DecisionUnderSomeLaws>>;
}

/**
 * A category of personal data a field is marked in, and that a port's calls, a recipient and an
 * automated decision name: one `bounda.personal-data.ts` declares and has not retired, or
 * `"default"`, that of the fields marked without one.
 */
export type PersonalCategoryName = AppPersonalCategory | typeof DEFAULT_PERSONAL_CATEGORY;

/**
 * A category `bounda.personal-data.ts` retired: nothing marks, decides on, returns or sends it any
 * more, while what was marked in it before is kept under its retention and exemptions and is
 * forgotten, restricted and lifted by its name, as `forget`, `restrict`, `unrestrict` and
 * `expectForgotten` take it beside a `PersonalCategoryName`. Every forgetting, restriction,
 * redaction, recipient notice and export that reaches it names it. `never` without retired
 * categories.
 */
export type RetiredPersonalCategoryName = AppRetiredPersonalCategory;

/**
 * What `forget(personId, options)` takes besides the person.
 */
export interface ForgetOptions {
  /**
   * Forgets these categories of the person and nothing else, as when they withdraw a consent or
   * object to direct marketing: their keys go, the rest stays readable, and the person is not
   * forgotten as a whole. Without it, every category is. A category an exemption of article 17(3)
   * applies to is kept, restricted, until its retention ends, either way. A retired category is
   * named as any other.
   */
  readonly categories?: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
  /**
   * Forgets after an objection the app upheld (article 21), recorded with `reason: "objection"`:
   * of a category an objection reaches, only a `legal-obligation` or `legal-claims` exemption keeps
   * anything, since the rest would keep processing what the person objected to, and what an earlier
   * forgetting kept of it goes too. Other categories are forgotten as without it.
   */
  readonly objection?: boolean;
}

// The laws of `Laws` that read nothing of what a category that holds `Kind` gives as the field: of
// `special`, those that ask for none while another does, and of `basis`, those whose condition
// stands in for it.
type Unread<
  Laws extends readonly PrivacyLaw[],
  Field extends CategoryField,
  Kind,
> = Field extends "special"
  ? AskingSpecial<Laws, Kind> extends readonly []
    ? never
    : Exclude<Laws[number], AskingSpecial<Laws, Kind>[number]>
  : Field extends "basis"
    ? ConditionForBasis<AskingSpecial<Laws, Kind>[number]>
    : never;

type CategoriesOf<Module> = Module extends { readonly categories: infer Categories }
  ? Categories
  : never;

// A category as one law reads it: each value of a law's vocabulary as `Said` gives it to the law.
type ReadBy<Category, Laws extends readonly PrivacyLaw[], Law extends PrivacyLaw> = {
  readonly [Key in keyof Category]: Key extends CategoryField
    ? Law extends Unread<Laws, Key, KindsOf<Category>>
      ? undefined
      : Said<Category[Key], Law, Key>
    : Category[Key];
};

// The module's categories as one law reads them: as they are declared under one law, which gives
// each value alone.
type CategoriesReadBy<Module, Law extends PrivacyLaw> =
  LawsOf<Module> extends readonly [PrivacyLaw]
    ? CategoriesOf<Module>
    : {
        readonly [Name in keyof CategoriesOf<Module>]: ReadBy<
          CategoriesOf<Module>[Name],
          LawsOf<Module>,
          Law
        >;
      };

// The law a message is of, after what it names, where the app is under several.
type UnderName<Module, Law extends PrivacyLaw> =
  LawsOf<Module> extends readonly [PrivacyLaw] ? "" : `, under ${Law},`;

type DecisionsOf<Module> = Module extends { readonly automatedDecisions: infer Decisions }
  ? Decisions
  : never;

type DecidedOn<Decision> = Decision extends { readonly categories: readonly (infer Category)[] }
  ? Category
  : never;

// The categories the module's decisions name that it does not declare, `never` when none.
type UndeclaredIn<Module> = {
  [Name in keyof DecisionsOf<Module>]: Exclude<
    DecidedOn<DecisionsOf<Module>[Name]>,
    | PersonalCategoriesOf<Module>
    | RetiredPersonalCategoriesOf<Module>
    | typeof DEFAULT_PERSONAL_CATEGORY
  >;
}[keyof DecisionsOf<Module>];

// The categories the module's decisions name that it retired, `never` when none.
type RetiredIn<Module> = {
  [Name in keyof DecisionsOf<Module>]: Extract<
    DecidedOn<DecisionsOf<Module>[Name]>,
    RetiredPersonalCategoriesOf<Module>
  >;
}[keyof DecisionsOf<Module>];

// The conditions of article 9(2) of the categories a decision names, as the law reads them, `never`
// when none is special.
type ConditionsOf<Module, Category, Law extends PrivacyLaw> = {
  [Name in Extract<Category, keyof CategoriesReadBy<Module, Law>>]: CategoriesReadBy<
    Module,
    Law
  >[Name] extends {
    readonly special: { readonly condition: infer Condition };
  }
    ? Condition
    : never;
}[Extract<Category, keyof CategoriesReadBy<Module, Law>>];

// What article 22(4) allows a decision on special categories to rest on.
type DecidableCondition = "explicit-consent" | "substantial-public-interest";

export const DECIDABLE_CONDITIONS: readonly SpecialCategoryCondition[] = [
  "explicit-consent",
  "substantial-public-interest",
] satisfies readonly DecidableCondition[];

// The decisions on special categories whose condition article 22(4) does not allow.
type UnallowedIn<Module> = "gdpr" extends LawsOf<Module>[number]
  ? UnallowedByGdprIn<Module>
  : never;

type UnallowedByGdprIn<Module> = {
  [Name in keyof DecisionsOf<Module>]: [
    Exclude<ConditionsOf<Module, DecidedOn<DecisionsOf<Module>[Name]>, "gdpr">, DecidableCondition>,
  ] extends [never]
    ? never
    : Name;
}[keyof DecisionsOf<Module>];

// The decisions on special categories that do not say their measures.
type UnmeasuredIn<Module> = "gdpr" extends LawsOf<Module>[number]
  ? UnmeasuredByGdprIn<Module>
  : never;

type UnmeasuredByGdprIn<Module> = {
  [Name in keyof DecisionsOf<Module>]: [
    ConditionsOf<Module, DecidedOn<DecisionsOf<Module>[Name]>, "gdpr">,
  ] extends [never]
    ? never
    : DecisionsOf<Module>[Name] extends { readonly measures: string }
      ? never
      : Name;
}[keyof DecisionsOf<Module>];

// The categories among `Category` the law reads as a `Shape`.
type ReadAs<Module, Category, Law extends PrivacyLaw, Shape> = {
  [Name in Extract<Category, keyof CategoriesReadBy<Module, Law>>]: CategoriesReadBy<
    Module,
    Law
  >[Name] extends Shape
    ? Name
    : never;
}[Extract<Category, keyof CategoriesReadBy<Module, Law>>];

interface Consented {
  readonly basis: "consent";
}

interface ExplicitlyConsented {
  readonly special: { readonly condition: "explicit-consent" };
}

// The categories among `Category` the person did not give explicit consent to, as the UK GDPR reads
// them: special categories of data are on their condition, whatever the basis.
type UnconsentedIn<Module, Category> = Exclude<
  Category,
  | ReadAs<Module, Category, "uk-gdpr", ExplicitlyConsented>
  | Exclude<
      ReadAs<Module, Category, "uk-gdpr", Consented>,
      ReadAs<Module, Category, "uk-gdpr", WithSpecial>
    >
>;

type AtDecision<
  Module,
  Name extends string,
> = `bounda.personal-data.ts: automated decision "${Name}"${UnderName<Module, "uk-gdpr">}`;

// What article 22B of the UK GDPR refuses of a decision, as its message says it, `never` when
// nothing.
type UkDecisionFault<
  Module,
  Name extends string,
  Decision,
  Category extends string = DecidedOn<Decision> & string,
> = [
  ReadAs<Module, Category, "uk-gdpr", { readonly basis: RecognisedLegitimateInterest }>,
] extends [never]
  ? [ConditionsOf<Module, Category, "uk-gdpr">] extends [never]
    ? LawsOf<Module> extends readonly [PrivacyLaw]
      ? Decision extends { readonly ground: string }
        ? `${AtDecision<Module, Name>} gives a ground, while it decides on no special categories of data, which alone need one (article 22B): leave ground out`
        : never
      : never
    : Decision extends { readonly ground: infer Ground }
      ? Said<Ground, "uk-gdpr", "ground"> extends "explicit-consent"
        ? [UnconsentedIn<Module, Category>] extends [never]
          ? never
          : `${AtDecision<Module, Name>} is on explicit-consent and decides on "${OneOf<UnconsentedIn<Module, Category>> & string}", which the person did not consent to (article 22B(2))`
        : [
              Exclude<ConditionsOf<Module, Category, "uk-gdpr">, UkSubstantialPublicInterest>,
            ] extends [never]
          ? never
          : `${AtDecision<Module, Name>} is on ${Said<Ground, "uk-gdpr", "ground"> & string} and decides on special categories of data whose condition is not one of substantial public interest (article 22B(3))`
      : `${AtDecision<Module, Name>} decides on special categories of data and must name its ground (article 22B)`
  : `${AtDecision<Module, Name>} decides on "${OneOf<ReadAs<Module, Category, "uk-gdpr", { readonly basis: RecognisedLegitimateInterest }>> & string}", which is on a recognised legitimate interest: no decision is made by automated means alone on it (article 22B(4))`;

type UkDecisionFaultsIn<Module> = "uk-gdpr" extends LawsOf<Module>[number]
  ? {
      [Name in keyof DecisionsOf<Module> & string]: UkDecisionFault<
        Module,
        Name,
        DecisionsOf<Module>[Name]
      >;
    }[keyof DecisionsOf<Module> & string]
  : never;

type Archival = Exclude<SpecificPurpose, "direct-marketing" | "inferring-characteristics">;

type ServesArchival<Category> = Category extends {
  readonly processedFor: readonly (infer Purpose)[];
}
  ? [Extract<Purpose, Archival>] extends [never]
    ? false
    : true
  : false;

// Whether an exemption of article 17(3) keeps the category past a forgetting, as
// `erasureExemptionsOf` decides it at boot.
type KeptPastForgetting<Category> = Category extends { readonly basis: "consent" }
  ? false
  : Category extends { readonly basis: "legal-obligation" | "public-task" }
    ? true
    : Category extends
          | { readonly special: { readonly condition: "public-health" | "legal-claims" } }
          | { readonly criminal: { readonly authority: "legal-claims" } }
      ? true
      : Category extends { readonly erasureExemption: DeclaredErasureExemption }
        ? true
        : false;

type KindsOf<Category> = Category extends { readonly holds: readonly (infer Kind)[] }
  ? Kind
  : never;

// The categories that give what `Field` says of kinds their `holds` names none of, `never` when none.
type GroundlessIn<Module, Law extends PrivacyLaw, Field extends "special" | "criminal", Kinds> = {
  [Name in keyof CategoriesReadBy<Module, Law>]: CategoriesReadBy<Module, Law>[Name] extends {
    readonly [Key in Field]: object;
  }
    ? [Extract<KindsOf<CategoriesReadBy<Module, Law>[Name]>, Kinds>] extends [never]
      ? Name
      : never
    : never;
}[keyof CategoriesReadBy<Module, Law>] &
  string;

// What `special` and `criminal` say without data to say it of, as the message says it, `true` when
// nothing.
type GroundRules<Module, Law extends PrivacyLaw> = [
  GroundlessIn<Module, Law, "special", SpecialCategoryKind>,
] extends [never]
  ? [GroundlessIn<Module, Law, "criminal", CriminalDataKind>] extends [never]
    ? true
    : `bounda.personal-data.ts: category "${GroundlessIn<Module, Law, "criminal", CriminalDataKind>}"${UnderName<Module, Law>} gives criminal, while its holds names no criminal-records (article 10): leave criminal out, or add them to holds`
  : `bounda.personal-data.ts: category "${GroundlessIn<Module, Law, "special", SpecialCategoryKind>}"${UnderName<Module, Law>} gives special, while its holds names no special category of data (article 9): leave special out, or add to holds what it contains`;

// The categories whose declaration breaks a rule, `never` when none does.
type BreakingIn<
  Module,
  Law extends PrivacyLaw,
  Rule extends "kept-on-consent" | "kept-marketing" | "unserved" | "unfounded",
> = {
  [Name in keyof CategoriesReadBy<Module, Law>]: Breaks<
    CategoriesReadBy<Module, Law>[Name],
    Rule
  > extends true
    ? Name
    : never;
}[keyof CategoriesReadBy<Module, Law>];

type Breaks<Category, Rule> = Rule extends "kept-on-consent"
  ? KeptPastForgetting<Category> extends true
    ? Category extends { readonly special: { readonly condition: "explicit-consent" } }
      ? true
      : false
    : false
  : Rule extends "kept-marketing"
    ? KeptPastForgetting<Category> extends true
      ? Category extends { readonly processedFor: readonly (infer Purpose)[] }
        ? "direct-marketing" extends Purpose
          ? true
          : false
        : false
      : false
    : Rule extends "unserved"
      ? Category extends {
          readonly special: { readonly condition: "archiving-research-or-statistics" };
        }
        ? ServesArchival<Category> extends true
          ? false
          : true
        : false
      : Category extends {
            readonly erasureExemption: infer Exemption extends DeclaredErasureExemption;
          }
        ? Category extends { readonly basis: "consent" }
          ? true
          : Exemption extends "public-health"
            ? Category extends {
                readonly special: {
                  readonly condition: "health-or-social-care" | "public-health";
                };
              }
              ? false
              : true
            : ServesArchival<Category> extends true
              ? false
              : true
        : false;

// Whether a category's declaration retires it.
type IsRetired<Category> = Category extends { readonly retired: true } ? true : false;

/**
 * The names of the categories a `bounda.personal-data.ts` module declares and has not retired,
 * which the generator registers so `personal({ category })` and `forget` take only those.
 */
export type PersonalCategoriesOf<Module> = {
  [Name in keyof CategoriesOf<Module>]: IsRetired<CategoriesOf<Module>[Name]> extends true
    ? never
    : Name;
}[keyof CategoriesOf<Module>] &
  string;

/**
 * The names of the categories a `bounda.personal-data.ts` module retired, those declared with
 * `retired: true`, which `PersonalCategoriesOf` leaves out.
 */
export type RetiredPersonalCategoriesOf<Module> = {
  [Name in keyof CategoriesOf<Module>]: IsRetired<CategoriesOf<Module>[Name]> extends true
    ? Name
    : never;
}[keyof CategoriesOf<Module>] &
  string;

// What the module's categories break of the rules a law shares with the GDPR, as its message says
// it, `true` when nothing, or when the app is not under it.
type RulesOf<Module, Law extends "gdpr" | "uk-gdpr"> = Law extends LawsOf<Module>[number]
  ? GroundRules<Module, Law> extends true
    ? KeepingRules<Module, Law>
    : GroundRules<Module, Law>
  : true;

// The conditions of Schedule 1 to the Data Protection Act 2018 that are for certain special
// categories of data alone, each with those.
type Limits = {
  readonly [Condition in UkSubstantialPublicInterest as (typeof SCHEDULE_1_PART_2)[Condition]["only"] extends null
    ? never
    : Condition]: Extract<(typeof SCHEDULE_1_PART_2)[Condition]["only"], readonly string[]>;
};

// What the UK GDPR alone refuses of a category, as its message says it, `never` when nothing.
type UkFault<Category, At extends string> =
  | (Category extends { readonly special: { readonly condition: infer Condition } }
      ? Condition extends keyof Limits
        ? [
            Exclude<Extract<KindsOf<Category>, SpecialCategoryKind>, Limits[Condition][number]>,
          ] extends [never]
          ? never
          : `${At} holds special categories of data that its condition, ${Condition}, is not for: it is for ${Described<Limits[Condition]>} alone (Data Protection Act 2018, schedule 1, paragraph ${(typeof SCHEDULE_1_PART_2)[Condition]["paragraph"]})`
        : never
      : never)
  | (Category extends { readonly criminal: { readonly authority: infer Authority } }
      ? Authority extends "consent"
        ? KeptPastForgetting<Category> extends true
          ? `${At} is kept past a forgetting by an exemption of article 17(3), and cannot rest its criminal data on consent, which a withdrawal ends`
          : never
        : Authority extends "archiving-research-or-statistics"
          ? ServesArchival<Category> extends true
            ? never
            : `${At} holds criminal data under archiving-research-or-statistics and must name in processedFor the purpose of article 84B it serves`
          : never
      : never);

type UkFaultsIn<Module> = "uk-gdpr" extends LawsOf<Module>[number]
  ? {
      [Name in keyof CategoriesReadBy<Module, "uk-gdpr"> & string]: UkFault<
        CategoriesReadBy<Module, "uk-gdpr">[Name],
        `bounda.personal-data.ts: category "${Name}"${UnderName<Module, "uk-gdpr">}`
      >;
    }[keyof CategoriesReadBy<Module, "uk-gdpr"> & string]
  : never;

// What the FADP refuses of a category, as its message says it, `never` when nothing.
type FadpFault<Category, At extends string> = Category extends {
  readonly erasureExemption: infer Exemption extends FadpErasureExemption;
}
  ? Category extends { readonly basis: "consent" }
    ? `${At} is on consent, which a withdrawal leaves without a basis to keep it on, and cannot claim an erasureExemption`
    : "archiving-research-or-statistics" extends Exemption
      ? ServesArchival<Category> extends true
        ? never
        : `${At} claims archiving-research-or-statistics (article 31(2)(e)), which needs one of "archiving-in-the-public-interest", "scientific-or-historical-research", "statistics" in processedFor`
      : never
  : never;

type FadpFaultsIn<Module> = "fadp" extends LawsOf<Module>[number]
  ? {
      [Name in keyof CategoriesReadBy<Module, "fadp"> & string]: FadpFault<
        CategoriesReadBy<Module, "fadp">[Name],
        `bounda.personal-data.ts: category "${Name}"${UnderName<Module, "fadp">}`
      >;
    }[keyof CategoriesReadBy<Module, "fadp"> & string]
  : never;

// What the LGPD refuses of a category, as its message says it, `never` when nothing.
type LgpdFault<Category, At extends string> = [
  Extract<KindsOf<Category>, LgpdSensitiveKind>,
] extends [never]
  ? Category extends { readonly special: object }
    ? `${At} gives special, while its holds names no sensitive personal data (article 5(II)): leave special out, or add to holds what it contains`
    : LgpdExemptionFault<Category, At>
  : LgpdExemptionFault<Category, At>;

type LgpdExemptionFault<Category, At extends string> = Category extends {
  readonly erasureExemption: LgpdErasureExemption;
}
  ? [LgpdEnds<Category>] extends [never]
    ? ServesResearch<Category> extends true
      ? never
      : `${At} claims research-body (article 16(II)), which needs one of "scientific-or-historical-research", "statistics" in processedFor`
    : `${At} is on consent, which a withdrawal ends, and cannot claim an erasureExemption`
  : never;

// What a research body studies for, which archiving is not.
type ServesResearch<Category> = Category extends {
  readonly processedFor: readonly (infer Purpose)[];
}
  ? [Extract<Purpose, "scientific-or-historical-research" | "statistics">] extends [never]
    ? false
    : true
  : false;

type LgpdFaultsIn<Module> = "lgpd" extends LawsOf<Module>[number]
  ? {
      [Name in keyof CategoriesReadBy<Module, "lgpd"> & string]: LgpdFault<
        CategoriesReadBy<Module, "lgpd">[Name],
        `bounda.personal-data.ts: category "${Name}"${UnderName<Module, "lgpd">}`
      >;
    }[keyof CategoriesReadBy<Module, "lgpd"> & string]
  : never;

// What the CCPA refuses of a category, as its message says it, `never` when nothing.
type CcpaFault<Category, At extends string> =
  | (Category extends { readonly processedFor: readonly (infer Purpose)[] }
      ? "inferring-characteristics" extends Purpose
        ? [Exclude<Extract<KindsOf<Category>, CcpaSensitiveKind>, "bank-or-card-numbers">] extends [
            never,
          ]
          ? never
          : `${At} holds sensitive personal information (section 1798.140(ae)) and is processed for inferring-characteristics, which gives the person a right to limit it that Bounda has no way for yet (section 1798.121): infer from a category that holds none, or leave inferring-characteristics out`
        : never
      : never)
  | (Category extends {
      readonly erasureExemption: infer Exemption extends CcpaErasureExemption;
    }
      ? "consented-research" extends Exemption
        ? ServesResearch<Category> extends true
          ? never
          : `${At} claims consented-research (section 1798.105(d)(6)), which needs one of "scientific-or-historical-research", "statistics" in processedFor`
        : never
      : never);

type CcpaFaultsIn<Module> = "ccpa" extends LawsOf<Module>[number]
  ? {
      [Name in keyof CategoriesReadBy<Module, "ccpa"> & string]: CcpaFault<
        CategoriesReadBy<Module, "ccpa">[Name],
        `bounda.personal-data.ts: category "${Name}"${UnderName<Module, "ccpa">}`
      >;
    }[keyof CategoriesReadBy<Module, "ccpa"> & string]
  : never;

// The laws among `Law` that never disclose some of what a category holds, and may disclose the rest.
type Mixing<Category, Law extends PrivacyLaw> = Law extends unknown
  ? [Extract<KindsOf<Category>, UndisclosedKindTo<Law>>] extends [never]
    ? never
    : [Exclude<KindsOf<Category>, UndisclosedKindTo<Law>>] extends [never]
      ? never
      : Law
  : never;

// The categories in use that hold what a law never discloses beside anything else, each as its
// message says it. One retired is held back whole.
type MixedIn<Module> = [UndisclosedKindTo<LawsOf<Module>[number]>] extends [never]
  ? never
  : {
      [Name in keyof CategoriesOf<Module> & string]: IsRetired<
        CategoriesOf<Module>[Name]
      > extends true
        ? never
        : Mixing<CategoriesOf<Module>[Name], LawsOf<Module>[number]> extends infer Law
          ? Law extends PrivacyLaw
            ? `bounda.personal-data.ts: category "${Name}"${UnderName<Module, Law>} holds what ${Law} never discloses in an export beside other data: declare two categories`
            : never
          : never;
    }[keyof CategoriesOf<Module> & string];

// The laws among `Law` that do not admit the value.
type Unadmitting<Law extends PrivacyLaw, Field extends AskedField, Value> = Law extends unknown
  ? Value extends Admits<Law, Field>
    ? never
    : Law
  : never;

// The value as a message quotes it, when it is a word.
export type Quoted<Value> = Value extends string ? ` "${Value}"` : "";

type DoNotAdmit<Laws extends readonly string[]> =
  `${Joined<Laws>} ${Laws extends readonly [string] ? "does" : "do"} not admit`;

// Whether the value rests on a rule or a contract of a law of `Law` alone, as the start tells it.
type RestsOnOneLaw<Law extends PrivacyLaw, Field extends AskedField, Value> =
  Written<Field> extends NormField
    ? true
    : Law extends unknown
      ? Value extends NormsOf<Law, Field>
        ? true
        : never
      : never;

// The value as a message quotes it: its word, where the value is an object.
type QuotedWord<Field extends AskedField, Value> = Field extends keyof OwnKeys
  ? Value extends { readonly [Key in OwnKeys[Field]]: infer Word }
    ? Quoted<Word>
    : ""
  : Quoted<Value>;

// A value of the field, as a message leaves it to be written.
type Whole<Field extends AskedField> = Field extends keyof OwnKeys ? "{ … }" : "…";

type OneLawAlone = `which ${typeof RESTS_ON_ONE_LAW} and answers for no other`;

// Given alone under two laws or more: a word that rests on one law alone, one a law reads under its
// own name only, or, where two or more have such a notion, one that one of them does not admit.
type AloneFault<
  At extends string,
  Field extends AskedField,
  Value,
  Has extends readonly PrivacyLaw[],
> =
  true extends RestsOnOneLaw<Sharing<Has[number], Field>, Field, Value>
    ? `${At} gives its ${Written<Field>}${QuotedWord<Field, Value>} alone, ${OneLawAlone}: give one per law, { ${Listed<Has, Whole<Field>>} }${MayLeave<Has, Field>}`
    : NeedingNames<Has, Field> extends infer Own extends readonly [string, ...string[]]
      ? `${At} gives its ${Written<Field>}${Quoted<Value>} alone, while ${OwnNameOnly<Own>}: give one per law, ${EachNamed<Has, Field>}`
      : Has extends readonly [PrivacyLaw]
        ? never
        : Among<
              Has,
              Unadmitting<Sharing<Has[number], Field>, Field, Value>
            > extends infer Refusing extends readonly [string, ...string[]]
          ? `${At} gives its ${Written<Field>}${Quoted<Value>} alone, which ${DoNotAdmit<Refusing>}: give one per law, ${EachNamed<Has, Field>}`
          : never;

// One per law as a message says to write it, in each way there is.
type EachNamed<
  Has extends readonly PrivacyLaw[],
  Field extends AskedField,
> = `{ ${Listed<Has>} }${OrOtherwise<Has, Field>}${MayLeave<Has, Field>}`;

// `otherwise` beside no law's name.
type RestAloneFault<
  At extends string,
  Field extends AskedField,
  Has extends readonly PrivacyLaw[],
> =
  NeedingNames<Has, Field> extends infer Own extends readonly [string, ...string[]]
    ? `${At} gives otherwise for its ${Written<Field>} and names no law, while ${OwnNameOnly<Own>}: give one per law, ${EachNamed<Has, Field>}`
    : `${At} gives otherwise for its ${Written<Field>} and names no law: give the value alone${Has extends readonly [PrivacyLaw] ? "" : ` if every law${ButOwnName<Has, Field>} admits it, or one per law, { ${Listed<Has>} }${MayLeave<Has, Field>}`}`;

// `otherwise` beside the names of some laws, where none of those left reads it.
type RestForNoneFault<
  At extends string,
  Field extends AskedField,
  Unnamed extends readonly PrivacyLaw[],
> = Unnamed extends readonly []
  ? `${At} gives otherwise for its ${Written<Field>}, while it names every law that has one: leave otherwise out`
  : `${At} gives otherwise for its ${Written<Field>}, which answers for no law left, since ${OwnNameOnly<Unnamed>}: leave otherwise out`;

// The laws of `Unanswered` a declaration adds, and whether `otherwise` answers for any of them.
type AddFault<
  At extends string,
  Field extends AskedField,
  Named extends readonly string[],
  Unanswered extends readonly PrivacyLaw[],
> = `${At} gives its ${Written<Field>} under ${Joined<Named>} and leaves ${Joined<Unanswered>} unanswered: add ${Joined<Unanswered>}${Written<Field> extends NormField ? "" : [Sharing<Unanswered[number], Field>] extends [never] ? "" : `, or otherwise for the laws not named${ButOwnName<Unanswered, Field>}`}`;

// The laws among `Law` the value names and gives nothing.
type Unsaid<Value, Law extends PrivacyLaw> = Law extends keyof Value
  ? undefined extends Value[Law]
    ? Law
    : never
  : never;

// What the value gives under a law's name that the law does not admit, each as its message says.
type RefusedUnderName<
  At extends string,
  Field extends AskedField,
  Value,
  Law extends PrivacyLaw,
> = Law extends keyof Value
  ? Value[Law] extends Admits<Law, Field>
    ? never
    : `${At} gives its ${Written<Field>}${Quoted<Value[Law]>} under ${Law}, which ${Law} does not admit`
  : never;

type RefusedOtherwise<
  At extends string,
  Field extends AskedField,
  Rest,
  Unnamed extends readonly PrivacyLaw[],
> =
  Among<
    Unnamed,
    Unadmitting<Sharing<Unnamed[number], Field>, Field, Rest>
  > extends infer Refusing extends readonly [string, ...string[]]
    ? `${At} gives otherwise${Quoted<Rest>} for its ${Written<Field>}, which ${DoNotAdmit<Refusing>}`
    : never;

// One message per law, each whole.
type UnsaidFault<
  At extends string,
  Field extends AskedField,
  Law extends string,
> = Law extends PrivacyLaw
  ? Demanding<[Law], Field> extends readonly []
    ? `${At} gives its ${Written<Field>} under ${Law} as undefined: give ${Law} a value, or leave ${Law} out`
    : `${At} gives its ${Written<Field>} under ${Law} as undefined, which leaves ${Law} unanswered: give ${Law} a value`
  : never;

type NoNotionFault<
  At extends string,
  Field extends AskedField,
  Law extends string,
  Unasked extends string,
> = Law extends PrivacyLaw
  ? `${At} gives its ${Written<Field>} for ${Law}, which ${Field extends LawField ? (Having<[Law], Field> extends readonly [] ? `has no ${Field} of its own` : Unasked) : Unasked}: leave ${Law} out`
  : never;

// A key of the object that is neither `otherwise` nor a law the app is under: of `special` or
// `criminal`, one of the value's own, which says it is given alone and per law at once.
type StrayFault<
  At extends string,
  Field extends AskedField,
  Stray extends string,
  Laws extends readonly PrivacyLaw[],
  Has extends readonly PrivacyLaw[],
> = Field extends keyof OwnKeys
  ? OwnKeys[Field] extends Stray
    ? `${At} gives its ${Written<Field>} both alone, by ${OwnKeys[Field]}, and per law: give the whole of it under each law's name, { ${Listed<Has, "{ … }">} }`
    : NotALawFault<At, Field, Stray, Laws>
  : NotALawFault<At, Field, Stray, Laws>;

type NotALawFault<
  At extends string,
  Field extends AskedField,
  Stray extends string,
  Laws extends readonly PrivacyLaw[],
> = Stray extends unknown
  ? `${At} gives its ${Written<Field>} for "${Stray}", which is not a law the app is under: laws names ${Described<Laws>}`
  : never;

type OtherwiseOnOneLawFault<
  At extends string,
  Field extends AskedField,
  Rest,
  Has extends readonly PrivacyLaw[],
> = `${At} gives otherwise${QuotedWord<Field, Rest>} for its ${Written<Field>}, ${OneLawAlone}: give one per law, { ${Listed<Has, Whole<Field>>} }${MayLeave<Has, Field>}`;

// Given one per law: what `givenEachLaw` refuses at the start, in its order and its words, and a
// value a law does not admit.
type PerLawFormFault<
  At extends string,
  Field extends AskedField,
  Value,
  Laws extends readonly PrivacyLaw[],
  Has extends readonly PrivacyLaw[],
  Unasked extends string,
> = [Exclude<keyof Value, Laws[number] | "otherwise">] extends [never]
  ? [Exclude<keyof Value, Has[number] | "otherwise">] extends [never]
    ? [Unsaid<Value, Has[number]>] extends [never]
      ? Among<Has, keyof Value> extends infer Named extends readonly [PrivacyLaw, ...PrivacyLaw[]]
        ? Among<Has, Exclude<Has[number], keyof Value>> extends infer Unnamed extends
            readonly PrivacyLaw[]
          ? Value extends { readonly otherwise: infer Rest }
            ? true extends (
                [Sharing<Unnamed[number], Field>] extends [never]
                  ? false
                  : RestsOnOneLaw<Sharing<Unnamed[number], Field>, Field, Rest>
              )
              ? OtherwiseOnOneLawFault<At, Field, Rest, Has>
              : Among<Unnamed, OwnNameAsked<Unnamed[number], Field>> extends infer Own extends
                    readonly [string, ...string[]]
                ? `${At} gives its ${Written<Field>} under ${Joined<Named>} and otherwise, and leaves ${Joined<Own>} unanswered, while ${OwnNameOnly<Own>}: add ${Joined<Own>}${[Sharing<Unnamed[number], Field>] extends [never] ? " in place of otherwise" : ""}`
                : [Sharing<Unnamed[number], Field>] extends [never]
                  ? RestForNoneFault<At, Field, Unnamed>
                  : undefined extends Rest
                    ? Lacking<Unnamed, Field, Value> extends infer Unanswered extends readonly [
                        PrivacyLaw,
                        ...PrivacyLaw[],
                      ]
                      ? `${At} gives otherwise for its ${Written<Field>} as undefined, which leaves ${Joined<Unanswered>} unanswered: give otherwise a value`
                      : `${At} gives otherwise for its ${Written<Field>} as undefined: give otherwise a value, or leave otherwise out`
                    :
                        | RefusedUnderName<At, Field, Value, Named[number]>
                        | RefusedOtherwise<At, Field, Rest, Unnamed>
            : Lacking<Unnamed, Field, Value> extends infer Unanswered extends readonly [
                  PrivacyLaw,
                  ...PrivacyLaw[],
                ]
              ? AddFault<At, Field, Named, Unanswered>
              : RefusedUnderName<At, Field, Value, Named[number]>
          : never
        : Value extends { readonly otherwise: infer Rest }
          ? true extends RestsOnOneLaw<Sharing<Has[number], Field>, Field, Rest>
            ? OtherwiseOnOneLawFault<At, Field, Rest, Has>
            : RestAloneFault<At, Field, Has>
          : `${At} gives its ${Written<Field>} per law and names no law: give one under ${Joined<Has>}`
      : UnsaidFault<At, Field, Unsaid<Value, Has[number]>>
    : NoNotionFault<At, Field, Exclude<keyof Value, Has[number] | "otherwise"> & string, Unasked>
  : StrayFault<At, Field, Exclude<keyof Value, Laws[number] | "otherwise"> & string, Laws, Has>;

// The fields whose value is an object, by its one key, as the start knows them.
interface OwnKeys {
  readonly special: "condition";
  readonly criminal: "authority";
}

// What the start takes for no object of keys, where the compiler may: a branded word is one to it.
type NoRecord = string | readonly unknown[] | ((...args: never) => unknown);

// The keys of the value, but its own, that hold a value of the field, or any object of keys where
// its own is missing.
type HoldingValue<Value, Own extends string> = {
  [Key in Exclude<keyof Value, Own>]-?: Value[Key] extends NoRecord
    ? never
    : Value[Key] extends object
      ? Own extends keyof Value
        ? // Of any key, as `any` or a dictionary is, nothing says it has the field's.
          string extends keyof Value[Key]
          ? never
          : Own extends keyof Value[Key]
            ? Key
            : never
        : Key
      : never;
}[Exclude<keyof Value, Own>];

// Whether a value is given one per law, as the start tells it: every object is, but one of
// `special` or `criminal` that names no law and holds none of its values under another key.
export type IsPerLaw<Field extends AskedField, Value, Laws extends readonly PrivacyLaw[]> = [
  Value,
] extends [object]
  ? [Value] extends [NoRecord]
    ? false
    : Field extends keyof OwnKeys
      ? [
          Extract<keyof Value, Laws[number] | "otherwise"> | HoldingValue<Value, OwnKeys[Field]>,
        ] extends [never]
        ? false
        : true
      : true
  : false;

// What a value says wrongly of the laws, by the name of what declares it, which the declaration's
// own types, refusing it where the value is, do not give. Under one law, one per law is refused as
// such, since alone the value says the same.
export type PerLawFault<
  At extends string,
  Field extends AskedField,
  Value,
  Laws extends readonly PrivacyLaw[],
  Unasked extends string = `has no ${Written<Field>} of its own`,
  Asked extends readonly PrivacyLaw[] = Having<Laws, Field>,
> = Laws extends readonly [PrivacyLaw]
  ? IsPerLaw<Field, Value, Laws> extends true
    ? `${At} gives its ${Written<Field>} per law, and the app is under one: give the value alone`
    : never
  : Asked extends infer Has extends readonly [PrivacyLaw, ...PrivacyLaw[]]
    ? IsPerLaw<Field, Value, Laws> extends true
      ? PerLawFormFault<At, Field, Value, Laws, Has, Unasked>
      : AloneFault<At, Field, Value, Has>
    : never;

// One of several faults, whichever: the compiler prints a single one as the sentence it is, and
// several by the name of the type that holds them, with the path of the module they are of.
export type OneOf<Faults> = (
  Faults extends unknown
    ? (fault: () => Faults) => void
    : never
) extends (fault: infer Carried) => void
  ? Carried extends () => infer Fault
    ? Fault
    : never
  : never;

type PerLawFaultsOf<At extends string, Declared, Laws extends readonly PrivacyLaw[]> = {
  [Field in CategoryField]: Declared extends { readonly [Key in Field]: infer Value }
    ? [Value] extends [undefined]
      ? never
      : Having<Laws, Field> extends readonly []
        ? `${At} gives its ${Field}, which no law the app is under has: leave ${Field} out`
        : AskedFault<At, Field, Value, Laws, AskingSpecial<Laws, KindsOf<Declared>>>
    : never;
}[CategoryField];

// A category's `basis` and `special` are asked by the laws that ask for them of what it holds, those
// of `OnSpecial` for its `special`: where none does, each law says what is wrong with it.
type AskedFault<
  At extends string,
  Field extends CategoryField,
  Value,
  Laws extends readonly PrivacyLaw[],
  OnSpecial extends readonly PrivacyLaw[],
> = Field extends "basis"
  ? AskingBasis<Laws, OnSpecial[number]> extends infer Asking extends readonly PrivacyLaw[]
    ? Asking extends readonly []
      ? `${At} gives its basis, which no law the app is under reads beside the condition in special: leave basis out`
      : Asking extends Having<Laws, "basis">
        ? PerLawFault<At, Field, Value, Laws>
        : PerLawFault<At, Field, Value, Laws, "reads the condition in special in its place", Asking>
    : never
  : Field extends "special"
    ? OnSpecial extends readonly [] | Having<Laws, "special">
      ? PerLawFault<At, Field, Value, Laws>
      : PerLawFault<At, Field, Value, Laws, "asks for none of what it holds", OnSpecial>
    : PerLawFault<At, Field, Value, Laws>;

// A category without a basis some law asks for of what it holds. Where a condition may stand in for
// one, `CategoryByAsking` takes a category by the `special` it gives, whichever its kinds.
type BaselessFault<At extends string, Declared, Laws extends readonly PrivacyLaw[]> = [
  ConditionForBasis<Laws[number]>,
] extends [never]
  ? never
  : Declared extends { readonly basis: Given }
    ? never
    : Demanding<
          AskingBasis<Laws, AskingSpecial<Laws, KindsOf<Declared>>[number]>,
          "basis"
        > extends readonly [infer Law extends PrivacyLaw, ...PrivacyLaw[]]
      ? `${At}${Laws extends readonly [PrivacyLaw] ? "" : `, under ${Law},`} must name its basis`
      : never;

// The laws the categories a decision names hold special categories of data under.
type OnSpecialIn<Module, Decision> = {
  [Law in LawsOf<Module>[number]]: [ConditionsOf<Module, DecidedOn<Decision>, Law>] extends [never]
    ? never
    : Law;
}[LawsOf<Module>[number]];

// A decision's ground is asked by the laws that ask one of a decision on what it decides on.
type GroundFaultOf<Module, Name extends string, Decision> = Decision extends {
  readonly ground: infer Ground;
}
  ? Having<LawsOf<Module>, "ground"> extends readonly []
    ? `bounda.personal-data.ts: automated decision "${Name}" gives its ground, which no law the app is under has: leave ground out`
    : AskingGround<LawsOf<Module>, OnSpecialIn<Module, Decision>> extends infer Asking extends
          readonly PrivacyLaw[]
      ? Asking extends readonly []
        ? // Under one law, that law's own rules say it.
          LawsOf<Module> extends readonly [PrivacyLaw]
          ? never
          : `bounda.personal-data.ts: automated decision "${Name}" gives its ground, while it decides on no special categories of data, which alone need one under the laws the app is under: leave ground out`
        : PerLawFault<
            `bounda.personal-data.ts: automated decision "${Name}"`,
            "ground",
            Ground,
            LawsOf<Module>,
            Asking extends Having<LawsOf<Module>, "ground"> ? "has no ground of its own" : NoGround,
            Asking
          >
      : never
  : never;

// What a decision is about is asked by every law that has such a notion, and by none otherwise.
type AboutFaultOf<Module, Name extends string, Decision> = Decision extends {
  readonly about: infer About;
}
  ? Having<LawsOf<Module>, "about"> extends readonly []
    ? `bounda.personal-data.ts: automated decision "${Name}" gives its about, which no law the app is under has: leave about out`
    : PerLawFault<
        `bounda.personal-data.ts: automated decision "${Name}"`,
        "about",
        About,
        LawsOf<Module>
      >
  : Having<LawsOf<Module>, "about"> extends readonly []
    ? never
    : `bounda.personal-data.ts: automated decision "${Name}" must say in about what it decides, which ${Joined<Having<LawsOf<Module>, "about">>} ${Having<LawsOf<Module>, "about"> extends readonly [string] ? "asks" : "ask"}`;

type NoGround = "asks none of a decision on no special categories of data";

type EachPerLawFaultIn<Module> =
  | {
      [Name in keyof CategoriesOf<Module> & string]:
        | PerLawFaultsOf<
            `bounda.personal-data.ts: category "${Name}"`,
            CategoriesOf<Module>[Name],
            LawsOf<Module>
          >
        | BaselessFault<
            `bounda.personal-data.ts: category "${Name}"`,
            CategoriesOf<Module>[Name],
            LawsOf<Module>
          >;
    }[keyof CategoriesOf<Module> & string]
  | {
      [Name in keyof DecisionsOf<Module> & string]:
        | GroundFaultOf<Module, Name, DecisionsOf<Module>[Name]>
        | AboutFaultOf<Module, Name, DecisionsOf<Module>[Name]>;
    }[keyof DecisionsOf<Module> & string];

// Whether each value a law has a say on, of every category or decision of `Declared`, is given one
// per law.
type EachIsPerLaw<
  Declared,
  Field extends CategoryField | DecisionField,
  Laws extends readonly PrivacyLaw[],
> = Declared[keyof Declared] extends infer Each
  ? Each extends unknown
    ? {
        [Key in Field & keyof Each]: IsPerLaw<Key, Each[Key], Laws>;
      }[Field & keyof Each]
    : never
  : never;

// Whether a category of `Declared` gives a field no law has.
type GivesUnheld<Declared, Laws extends readonly PrivacyLaw[]> = {
  [Field in CategoryField]: Having<Laws, Field> extends readonly []
    ? Declared[keyof Declared] extends infer Each
      ? Each extends { readonly [Key in Field]: Given }
        ? true
        : never
      : never
    : never;
}[CategoryField];

// Whether a decision of `Declared` says what it is about where no law asks, or does not where one does.
type AboutMisgiven<
  Declared,
  Laws extends readonly PrivacyLaw[],
> = Declared[keyof Declared] extends infer Each
  ? Each extends { readonly about: unknown }
    ? Having<Laws, "about"> extends readonly []
      ? true
      : never
    : Having<Laws, "about"> extends readonly []
      ? never
      : true
  : never;

// Under one law, unless its condition may stand in for a basis, a fault is a value given per law, or
// for no law, which one look at every value finds or rules out before each is told by its name.
type PerLawFaultsIn<Module> =
  LawsOf<Module> extends readonly [PrivacyLaw]
    ? true extends
        | GivesUnheld<CategoriesOf<Module>, LawsOf<Module>>
        | ([ConditionForBasis<LawsOf<Module>[number]>] extends [never] ? never : true)
        | EachIsPerLaw<CategoriesOf<Module>, CategoryField, LawsOf<Module>>
        | EachIsPerLaw<DecisionsOf<Module>, DecisionField, LawsOf<Module>>
        | AboutMisgiven<DecisionsOf<Module>, LawsOf<Module>>
      ? EachPerLawFaultIn<Module>
      : never
    : EachPerLawFaultIn<Module>;

type Requiring<
  Category,
  Laws extends readonly PrivacyLaw[],
  Law extends PrivacyLaw = Laws[number],
> = Law extends unknown
  ? ReadingOf<Category, Laws, Law>["requires"] extends true
    ? Law
    : never
  : never;

// What the laws that do not require the category kept end it by, each as the message says it.
type Ending<
  Category,
  Laws extends readonly PrivacyLaw[],
  Kept extends PrivacyLaw,
  Law extends PrivacyLaw = Laws[number],
> = Law extends Kept
  ? never
  : [ReadingOf<Category, Laws, Law>["ends"]] extends [never]
    ? never
    : `under ${Law} ${ReadingOf<Category, Laws, Law>["ends"] & string}`;

// The categories one law requires kept while another has them end whatever keeps them, each as its
// message says it: no rule says which of the two gives way.
type ContradictingIn<Module> = {
  [Name in keyof CategoriesOf<Module> & string]: [
    Requiring<CategoriesOf<Module>[Name], LawsOf<Module>>,
  ] extends [never]
    ? never
    : [
          Ending<
            CategoriesOf<Module>[Name],
            LawsOf<Module>,
            Requiring<CategoriesOf<Module>[Name], LawsOf<Module>>
          >,
        ] extends [never]
      ? never
      : `bounda.personal-data.ts: category "${Name}" must be kept under ${Requiring<CategoriesOf<Module>[Name], LawsOf<Module>>}, while ${Ending<CategoriesOf<Module>[Name], LawsOf<Module>, Requiring<CategoriesOf<Module>[Name], LawsOf<Module>>>}: declare two categories`;
}[keyof CategoriesOf<Module> & string];

// The laws among `Law` that do not keep the category past a forgetting.
type Erasing<
  Category,
  Laws extends readonly PrivacyLaw[],
  Law extends PrivacyLaw,
> = Law extends unknown
  ? ReadingOf<Category, Laws, Law>["keeps"] extends true
    ? never
    : Law
  : never;

// The categories whose exemption, claimed under some laws, comes to nothing by a law it leaves out,
// each as `unkept` says it at the start.
type UnkeptIn<Module> = {
  [Name in keyof CategoriesOf<Module> & string]: CategoriesOf<Module>[Name] extends {
    readonly erasureExemption: infer Claimed extends object;
  }
    ? [Requiring<CategoriesOf<Module>[Name], LawsOf<Module>>] extends [never]
      ? Among<
          LawsOf<Module>,
          Erasing<
            CategoriesOf<Module>[Name],
            LawsOf<Module>,
            Exclude<LawsOf<Module>[number], keyof Claimed>
          >
        > extends infer Lost extends readonly [string, ...string[]]
        ? `bounda.personal-data.ts: category "${Name}" claims an erasureExemption under ${Joined<Among<LawsOf<Module>, keyof Claimed>>}, while ${Joined<Lost>} ${Lost extends readonly [string] ? "does" : "do"} not keep it, so a forgetting erases it: declare what keeps it under ${Joined<Lost>}, or leave erasureExemption out`
        : never
      : never
    : never;
}[keyof CategoriesOf<Module> & string];

// What the module's categories break, as its message says it, `true` when nothing.
type CategoryRules<Module> =
  RulesOf<Module, "gdpr"> extends true
    ? RulesOf<Module, "uk-gdpr"> extends true
      ? [
          | UkFaultsIn<Module>
          | FadpFaultsIn<Module>
          | LgpdFaultsIn<Module>
          | CcpaFaultsIn<Module>
          | MixedIn<Module>,
        ] extends [never]
        ? LawsOf<Module> extends readonly [PrivacyLaw]
          ? true
          : [ContradictingIn<Module>] extends [never]
            ? [UnkeptIn<Module>] extends [never]
              ? true
              : OneOf<UnkeptIn<Module>>
            : OneOf<ContradictingIn<Module>>
        : OneOf<
            | UkFaultsIn<Module>
            | FadpFaultsIn<Module>
            | LgpdFaultsIn<Module>
            | CcpaFaultsIn<Module>
            | MixedIn<Module>
          >
      : RulesOf<Module, "uk-gdpr">
    : RulesOf<Module, "gdpr">;

// The article that says what archiving, research and statistics may be processed for.
interface ResearchArticles {
  readonly gdpr: "89(1)";
  readonly "uk-gdpr": "84B";
}

type AtModule<Module, Law extends PrivacyLaw> = `bounda.personal-data.ts${UnderName<Module, Law>}`;

type KeepingRules<Module, Law extends keyof ResearchArticles> = [
  BreakingIn<Module, Law, "unserved">,
] extends [never]
  ? [BreakingIn<Module, Law, "unfounded">] extends [never]
    ? [BreakingIn<Module, Law, "kept-on-consent">] extends [never]
      ? [BreakingIn<Module, Law, "kept-marketing">] extends [never]
        ? true
        : `${AtModule<Module, Law>} declares a category for direct-marketing that an exemption of article 17(3) keeps past a forgetting, while an objection must stop it (article 21(3))`
      : `${AtModule<Module, Law>} declares a category that an exemption of article 17(3) keeps past a forgetting whose special data rests on explicit-consent, which a withdrawal ends`
    : `${AtModule<Module, Law>} declares an erasureExemption that does not apply: never on consent, public-health only on special data on health-or-social-care or public-health, archiving-research-or-statistics only for a purpose of article ${ResearchArticles[Law]}`
  : `${AtModule<Module, Law>} declares special data on archiving-research-or-statistics without naming in processedFor the purpose of article ${ResearchArticles[Law]} it serves`;

// What the module's `laws` get wrong, as its message says it, `true` when nothing.
type LawRules<Module> = Module extends { readonly laws: infer Laws }
  ? Laws extends PersonalDataLaws
    ? true
    : number extends (Laws extends readonly unknown[] ? Laws["length"] : never)
      ? 'bounda.personal-data.ts exports laws that TypeScript widened, as it does to string[], so their type no longer says which they are: write ["gdpr"] satisfies PersonalData.Laws, or ["gdpr"] as const'
      : "bounda.personal-data.ts exports laws that name none, one twice or one Bounda does not admit: it admits gdpr, uk-gdpr, fadp, lgpd and ccpa; type them with satisfies PersonalData.Laws"
  : 'bounda.personal-data.ts must export laws, the privacy laws the app is under, such as ["gdpr"]: Bounda admits gdpr, uk-gdpr, fadp, lgpd and ccpa';

/**
 * `true` when a `bounda.personal-data.ts` module exports `laws`, `categories` and
 * `automatedDecisions` as Bounda reads them, declares no category `default`, gives `special` and
 * `criminal` only to a category that holds such data, gives special data on
 * `archiving-research-or-statistics` its purpose of article 89(1), claims an `erasureExemption`
 * only where it applies, keeps past a forgetting neither special data on `explicit-consent` nor a
 * category for `direct-marketing`, and its decisions name only categories it declares or
 * `"default"`, and decide on special categories only as article 22(4) allows; otherwise a message
 * saying what to change, which the generator's `.bounda/types.ts` fails to compile on.
 */
export type DeclaresPersonalData<Module> =
  LawRules<Module> extends true ? DeclaresCategories<Module> : LawRules<Module>;

type DeclaresCategories<Module> = [CategoriesOf<Module>] extends [never]
  ? "bounda.personal-data.ts must export categories, each with its basis, what it holds, its retention, purposes and sources"
  : [PerLawFaultsIn<Module>] extends [never]
    ? DeclaresEachCategory<Module>
    : OneOf<PerLawFaultsIn<Module>>;

type DeclaresEachCategory<Module> =
  CategoriesOf<Module> extends CategoriesUnder<LawsOf<Module>>
    ? typeof DEFAULT_PERSONAL_CATEGORY extends Extract<keyof CategoriesOf<Module>, string>
      ? 'bounda.personal-data.ts declares "default", the category of fields marked without one; name it otherwise'
      : CategoryRules<Module> extends true
        ? [DecisionsOf<Module>] extends [never]
          ? "bounda.personal-data.ts must export automatedDecisions, {} when the app decides nothing about a person by automated means alone"
          : DecisionsOf<Module> extends AutomatedDecisionsUnder<LawsOf<Module>, string>
            ? [UndeclaredIn<Module>] extends [never]
              ? [RetiredIn<Module>] extends [never]
                ? [UnallowedIn<Module>] extends [never]
                  ? [UnmeasuredIn<Module>] extends [never]
                    ? [UkDecisionFaultsIn<Module>] extends [never]
                      ? true
                      : OneOf<UkDecisionFaultsIn<Module>>
                    : "bounda.personal-data.ts has an automated decision on special categories of data that does not say its measures (article 22(4))"
                  : "bounda.personal-data.ts has an automated decision on special categories of data whose condition is neither explicit-consent nor substantial-public-interest (article 22(4))"
                : "bounda.personal-data.ts has an automated decision on a category it retired"
              : "bounda.personal-data.ts has an automated decision on a category it does not declare"
            : `bounda.personal-data.ts declares an automated decision without its categories, logic, significance, consequences, profiling or ground${Having<LawsOf<Module>, "about"> extends readonly [] ? "" : ", or with an about Bounda does not know"}`
        : CategoryRules<Module>
    : "bounda.personal-data.ts declares a category without a basis Bounda knows, a retention, a purpose or a source, without holds, the kinds of data it contains, or naming one there Bounda does not know, with special or criminal data without a condition or authority Bounda knows, or with a purpose in processedFor or an erasureExemption Bounda does not know";

/**
 * Why a person's processing is restricted, as article 18(1) of the GDPR names the cases:
 * `accuracy-contested`, while the controller verifies data the person says is wrong (a);
 * `unlawful-processing`, processing that was unlawful and the person asked to keep rather than
 * erase (b); `legal-claims`, data the controller no longer needs and the person needs for a legal
 * claim (c); `objection-pending`, while an objection under article 21(1) is weighed (d), only of a
 * category on `public-task` or `legitimate-interests` not for `direct-marketing`, whose objection
 * weighs nothing.
 */
export type RestrictionGround =
  | "accuracy-contested"
  | "unlawful-processing"
  | "legal-claims"
  | "objection-pending";

/**
 * Every ground, in the order of article 18(1).
 */
export const RESTRICTION_GROUNDS: readonly RestrictionGround[] = [
  "accuracy-contested",
  "unlawful-processing",
  "legal-claims",
  "objection-pending",
];

/**
 * On what basis restricted data is processed anyway, as the exceptions of article 18(2) name
 * them: the person's `consent`, `legal-claims`, the `protection-of-rights` of another person, or an
 * important `public-interest`; any of them opens every restricted value. `erasure-exemption` opens
 * only what a forgetting kept under an exemption of article 17(3), for what that exemption serves,
 * as each category's declaration names it, and nothing a person asked to restrict.
 */
export type RestrictionBasis =
  | "consent"
  | "legal-claims"
  | "protection-of-rights"
  | "public-interest"
  | "erasure-exemption";

/**
 * Every basis: those of article 18(2), then `erasure-exemption`.
 */
export const RESTRICTION_BASES: readonly RestrictionBasis[] = [
  "consent",
  "legal-claims",
  "protection-of-rights",
  "public-interest",
  "erasure-exemption",
];

/**
 * One restriction a person asked for and has not had lifted: its ground, the categories it covers,
 * `null` for every category and the person as a whole, and since when, as an ISO timestamp.
 */
export interface ProcessingRestriction {
  readonly ground: RestrictionGround;
  readonly categories: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[] | null;
  readonly since: string;
}

// Whether an objection under article 21(1) reaches the category and is weighed for it: on
// a basis it reaches, and not for direct marketing.
type Weighs<Category, Basis extends string> = Category extends { readonly basis: Basis }
  ? Category extends { readonly processedFor: readonly (infer Purpose)[] }
    ? "direct-marketing" extends Purpose
      ? false
      : true
    : true
  : false;

// Why the law has the category end whatever keeps it, in words that follow the law's name.
type Ends<Category> = Category extends { readonly basis: "consent" }
  ? "it is on consent, which a withdrawal ends"
  : Category extends { readonly special: { readonly condition: "explicit-consent" } }
    ? "its special categories of data rest on explicit-consent, which a withdrawal ends"
    : Category extends { readonly processedFor: readonly (infer Purpose)[] }
      ? "direct-marketing" extends Purpose
        ? "it is processed for direct-marketing, which an objection stops at once"
        : never
      : never;

type UkEnds<Category> = [Ends<Category>] extends [never]
  ? Category extends { readonly criminal: { readonly authority: "consent" } }
    ? "its criminal data rest on consent, which a withdrawal ends"
    : never
  : Ends<Category>;

type FadpKeeps<Category> = Category extends { readonly basis: "consent" }
  ? false
  : Category extends
        | { readonly basis: "legal-obligation" }
        | { readonly erasureExemption: FadpErasureExemption }
    ? true
    : false;

type LgpdEnds<Category> = Category extends { readonly basis: "consent" }
  ? "it is on consent, which a withdrawal ends"
  : Category extends { readonly special: { readonly condition: "explicit-consent" } }
    ? "its sensitive personal data rest on explicit-consent, which a withdrawal ends"
    : never;

// Whether the LGPD has the category on one of `Ground`: its condition, where it gives one, or else
// its basis.
type LgpdOn<Category, Ground extends string> = Category extends {
  readonly special: { readonly condition: infer Condition };
}
  ? Condition extends Ground
    ? true
    : false
  : Category extends { readonly basis: Ground }
    ? true
    : false;

type CcpaKeeps<Category> = Category extends
  | { readonly basis: "legal-obligation" }
  | { readonly erasureExemption: CcpaErasureExemption }
  ? true
  : false;

type LgpdKeeps<Category> = Category extends { readonly erasureExemption: LgpdErasureExemption }
  ? true
  : LgpdOn<Category, "legal-obligation" | "research-body" | "legal-claims" | "public-policy">;

// What each law reads in a category as it is declared for that law, by the law's name: whether the
// law requires it kept, whether it lets it be kept past a forgetting, why the law has it end whatever keeps it, `never` when it does not, and
// whether the law weighs an objection to it. `law-errors.test.ts` adds a law of its own to it.
export interface LawReadings<Category> {
  readonly gdpr: {
    readonly requires: Category extends { readonly basis: "legal-obligation" } ? true : false;
    readonly keeps: KeptPastForgetting<Category>;
    readonly ends: Ends<Category>;
    readonly weighs: Weighs<Category, "public-task" | "legitimate-interests">;
  };
  readonly "uk-gdpr": {
    readonly requires: Category extends { readonly basis: "legal-obligation" } ? true : false;
    readonly keeps: KeptPastForgetting<Category>;
    readonly ends: UkEnds<Category>;
    readonly weighs: Weighs<
      Category,
      "public-task" | RecognisedLegitimateInterest | "legitimate-interests"
    >;
  };
  readonly fadp: {
    readonly requires: Category extends { readonly basis: "legal-obligation" } ? true : false;
    readonly keeps: FadpKeeps<Category>;
    readonly ends: Category extends { readonly basis: "consent" }
      ? "it is on consent, which a withdrawal ends"
      : never;
    readonly weighs: false;
  };
  readonly lgpd: {
    readonly requires: LgpdOn<Category, "legal-obligation">;
    readonly keeps: LgpdKeeps<Category>;
    readonly ends: LgpdEnds<Category>;
    readonly weighs: false;
  };
  readonly ccpa: {
    readonly requires: Category extends { readonly basis: "legal-obligation" } ? true : false;
    readonly keeps: CcpaKeeps<Category>;
    readonly ends: never;
    readonly weighs: false;
  };
}

type ReadingOf<
  Category,
  Laws extends readonly PrivacyLaw[],
  Law extends PrivacyLaw,
> = Law extends unknown ? LawReadings<ReadBy<Category, Laws, Law>>[Law] : never;

// The categories of a module an objection some law gives is weighed for. Under one law the law
// reads each as it is declared.
type WeighedIn<Module> = {
  [Name in keyof CategoriesOf<Module>]: true extends (LawsOf<Module> extends readonly [
    infer Law extends PrivacyLaw,
  ]
    ? LawReadings<CategoriesOf<Module>[Name]>[Law]
    : ReadingOf<CategoriesOf<Module>[Name], LawsOf<Module>, LawsOf<Module>[number]>)["weighs"]
    ? Name
    : never;
}[keyof CategoriesOf<Module>];

/**
 * The names of the categories a `bounda.personal-data.ts` module declares that an objection under
 * article 21(1) reaches and is weighed for: on `public-task` or `legitimate-interests`, and not for
 * `direct-marketing`.
 */
export type ObjectionPendingCategoriesOf<Module> = Extract<WeighedIn<Module>, string>;

/**
 * A category `restrict` holds with `objection-pending`, while an objection under article 21(1) is
 * weighed (article 18(1)(d)): one `bounda.personal-data.ts` declares on `public-task` or
 * `legitimate-interests`, and not for `direct-marketing`, or `"default"`, which declares no basis.
 */
export type ObjectionPendingCategory = string extends AppPersonalCategory
  ? PersonalCategoryName
  :
      | (AppRegistry extends { readonly personalData: infer Module }
          ? ObjectionPendingCategoriesOf<Module>
          : never)
      | typeof DEFAULT_PERSONAL_CATEGORY;

/**
 * What `restrict(personId, options)` takes besides the person. `objection-pending` holds only
 * categories an objection under article 21(1) is weighed for, so it names them, unless every
 * category of the app is one.
 */
export type RestrictOptions =
  | {
      readonly ground: Exclude<RestrictionGround, "objection-pending">;
      /**
       * Restricts these categories of the person alone, as when they contest the accuracy of one
       * kind of data, a retired one included. Without it, the person as a whole is restricted,
       * every category included.
       */
      readonly categories?: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
    }
  | ([Exclude<PersonalCategoryName, ObjectionPendingCategory>] extends [never]
      ? {
          readonly ground: "objection-pending";
          /**
           * Holds these categories alone, those the objection reaches; without it, the person as
           * a whole, which every category of the app is weighed for.
           */
          readonly categories?: readonly ObjectionPendingCategory[];
        }
      : {
          readonly ground: "objection-pending";
          /**
           * The categories the objection reaches, which the app weighs it for: the person as a
           * whole would hold categories no objection under article 21(1) reaches.
           */
          readonly categories: readonly ObjectionPendingCategory[];
        });

/**
 * How long before the lift the person is told, as `unrestrict` takes it: a duration, after which
 * the restriction is lifted, or `"given"`, when they were told already and it is lifted at once.
 */
export type RestrictionNotice = DurationInput | "given";

/**
 * What `unrestrict(personId, options)` takes besides the person.
 */
export interface UnrestrictOptions {
  /**
   * Article 18(3) asks that the person be told before their restriction is lifted. A duration
   * announces the lift with `ProcessingRestrictionLiftAnnounced`, which the app tells them from,
   * and lifts it that long after; `"given"` lifts it at once, for a person told already.
   */
  readonly notice: RestrictionNotice;
  /**
   * Lifts the restrictions on this ground alone; every ground when omitted.
   */
  readonly ground?: RestrictionGround;
  /**
   * Lifts these categories alone from restrictions of categories, a retired one included; every
   * category when omitted. A restriction of the person as a whole is lifted as a whole.
   */
  readonly categories?: readonly (PersonalCategoryName | RetiredPersonalCategoryName)[];
}
