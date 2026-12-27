import type { DataLocation } from "../../modules/data-location.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import type { AppLawStatements, LawStatements, LawSubject } from "../../modules/law-statements.ts";
import type { LawField, NormField, OptionalField, OwnNameField } from "../../modules/per-law.ts";
import type { SpecificPurpose } from "../../modules/personal-data.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import type { CountryCode } from "../../modules/recipient.ts";
import type {
  DeclaredDecision,
  DeclaredPersonalCategory,
  PersonalCategory,
} from "../personal-data/categories.ts";
import type { InventoryFindingKind } from "../personal-data/inventory.ts";

/**
 * Where an adapter or a store declares it keeps its data, and what allows it there, unchecked: as
 * the store declares it, alone or one per law, or as one law is given it.
 */
export interface PlacedStore {
  readonly location?: DataLocation | undefined;
  readonly safeguard?: unknown;
}

export interface ReadRecipientArgs {
  // What the implementation gives the law as the recipient's kind and as its safeguard,
  // unchecked: `undefined` for what it gives none of.
  readonly kind: unknown;
  readonly safeguard: unknown;
  readonly country: CountryCode;
  // Refuses the declaration, with what is wrong with it after who declares it.
  readonly fail: (message: string) => never;
}

export interface ReadStoreSafeguardArgs {
  // The store, as a refusal names it.
  readonly path: string;
  // What the store gives the law as its safeguard, unchecked: `undefined` for none.
  readonly safeguard: unknown;
}

export interface ReadPlacementArgs extends ReadStoreSafeguardArgs {
  // Where `storage` keeps the app's data, and where the store keeps its own.
  readonly storage: DataLocation;
  readonly location: DataLocation;
  // How to keep the store where `storage` is, for the refusal.
  readonly fix: (storage: DataLocation) => string;
}

export type LawNorms = {
  readonly [Field in Exclude<LawField, NormField>]?: readonly string[];
};

// A category as one law reads it: what the app declares of it whatever the law, with the values the
// law's own `readCategory` gave of it.
export type CategoryUnder<Values> = Omit<DeclaredPersonalCategory, "under"> & Values;

// A category with what every law the tenant is under leaves of it together.
export interface ToldCategory
  extends DeclaredPersonalCategory,
    Pick<PersonalCategory, "survives"> {}

// As `CategoryUnder`, of a law that tells of the category rather than judges it.
export type ToldUnder<Values> = CategoryUnder<Values> & Pick<PersonalCategory, "survives">;

export interface ExemptionsKeepingFunction {
  <Exemption>(
    category: Pick<PersonalCategory, "survives">,
    exemptions: readonly Exemption[],
  ): readonly Exemption[];
}

// Of what a law spares from erasure, what does keep the category: nothing where a forgetting
// erases it under another law of the tenant, since what is told is what will happen.
export const exemptionsKeeping: ExemptionsKeepingFunction = ({ survives }, exemptions) =>
  survives.request ? exemptions : [];

// A decision as one law reads it, with the ground its `readDecision` gave.
export interface DecisionUnder<Ground> extends Omit<DeclaredDecision, "under"> {
  readonly ground: Ground;
}

export interface ExportArgs<Category = ToldCategory, Decision = DeclaredDecision> {
  readonly categories: {
    readonly all: readonly Category[];
    readonly declared: readonly Category[];
  };
  // Those that decide on a category the person has data of.
  readonly decisions: readonly Decision[];
}

export interface ReadCategoryArgs {
  // What `bounda.personal-data.ts` gives the law of the category where a law has a say, unchecked:
  // `undefined` for what it gives none of.
  readonly written: {
    readonly basis: unknown;
    readonly special: unknown;
    readonly criminal: unknown;
    readonly erasureExemption: unknown;
  };
  readonly holds: readonly PersonalDataKind[];
  readonly processedFor: readonly SpecificPurpose[];
  // The category, as a message names it.
  readonly at: string;
}

export interface ReadDecisionArgs<Category = DeclaredPersonalCategory> {
  // What `bounda.personal-data.ts` gives the law as the decision's ground and as what it is about,
  // unchecked.
  readonly ground: unknown;
  readonly about: unknown;
  readonly measures: string | undefined;
  // Those it decides on, in the order the app declares them.
  readonly categories: readonly Category[];
  // The decision, as a message names it.
  readonly at: string;
}

/**
 * What a law says of keeping a category once its person is forgotten.
 */
export interface KeptUnderLaw {
  // Whether the law itself requires keeping it, which forgetting a tenant spares.
  readonly obliged: boolean;
  // Whether it outlives a forgetting on request, and one after an objection the app upheld.
  readonly request: boolean;
  readonly objection: boolean;
}

/**
 * What a privacy law says of personal data, of a category and a decision as it reads them itself:
 * the one place that knows its articles, its vocabulary, what it admits in a declaration, what it
 * keeps past a forgetting, its territory and the countries it takes for adequate.
 */
export interface LawReading<Name extends PrivacyLaw, Values, Ground> {
  // What it has a notion of among what a declaration may give one per law.
  readonly fields: readonly LawField[];
  // Those of `fields` it lets a declaration leave out.
  readonly optional: readonly OptionalField[];
  // Those of `fields` that, under two laws or more, it reads under its own name alone.
  readonly ownName: readonly OwnNameField[];
  // Of what a category may hold, the kinds it asks the category's `special` for: none where it has
  // no notion of it.
  readonly specialKinds: readonly PersonalDataKind[];
  // Whether that condition stands in for the category's `basis`, which it then asks for none of.
  readonly conditionForBasis: boolean;
  // The kinds it never lets an export disclose, not even to the person: none where it has no such
  // rule. A category in use that holds one holds no other kind but these.
  readonly undisclosedKinds: readonly PersonalDataKind[];
  // Whether a person's export is asked under it alone, as when it holds back what another law has
  // handed over.
  readonly exportedAlone: boolean;
  // Of the words it admits, those that rest on a rule of its own, by the field: under two laws or
  // more, none is another law's too. Every value of `NORM_FIELDS` is one, and is not listed.
  readonly norms: LawNorms;
  // Every word it admits as a category's `erasureExemption`.
  readonly claims: readonly string[];
  // Its values of a category that declares none, as the default one.
  readonly undeclared: Values;
  /**
   * The law's values of a category as it is declared for it. Throws `ConfigurationError` for what
   * the law does not admit, which the types would have refused.
   */
  readonly readCategory: (args: ReadCategoryArgs) => Values;
  // Whether it takes a ground of a decision on those categories.
  readonly takesGround: (categories: readonly CategoryUnder<Values>[]) => boolean;
  // As `readCategory`, of an automated decision's ground, or of what a law that asks for none reads
  // in its place.
  readonly readDecision: (args: ReadDecisionArgs<CategoryUnder<Values>>) => Ground;
  readonly keeps: (category: CategoryUnder<Values>) => KeptUnderLaw;
  // Why the law has the category end whatever keeps it, as a consent withdrawn does, in words that
  // follow the law's name; `null` when nothing does.
  readonly ends: (category: CategoryUnder<Values>) => string | null;
  // The bases an objection under article 21(1) is weighed on, as a declaration names them.
  readonly weighed: readonly string[];
  // Whether an objection the law gives the person reaches the category.
  readonly objectable: (category: CategoryUnder<Values>) => boolean;
  // Whether such an objection is weighed for it, so that it can be held while it is.
  readonly pendsObjection: (category: CategoryUnder<Values>) => boolean;
  readonly category: (category: ToldUnder<Values>) => LawStatements[Name]["category"];
  readonly decision: (decision: DecisionUnder<Ground>) => LawStatements[Name]["decision"];
  // Whether sending data to a recipient in the country rests on a safeguard its declaration gives
  // the law: not within its territory, nor where it takes the country for adequate as a whole.
  readonly takesSafeguard: (country: CountryCode) => boolean;
  /**
   * The recipient as the law reads its declaration. Refuses, through `fail`, a kind it does not
   * admit, a safeguard where it takes none, and none, or one it does not admit there, where it
   * takes one.
   */
  readonly recipient: (args: ReadRecipientArgs) => LawStatements[Name]["recipient"];
  // `undefined` for a category the app no longer has.
  readonly recipientCategory: (
    category: CategoryUnder<Values> | undefined,
  ) => LawStatements[Name]["recipientCategory"];
  // Refuses, with `ConfigurationError`, a safeguard that is no word the law has for a store,
  // wherever the store is kept.
  readonly storeSafeguard: (args: ReadStoreSafeguardArgs) => void;
  // Refuses, with `ConfigurationError`, a store kept where the law does not allow it, the app's
  // data being where `storage` is: a safeguard where it takes none, and none, or one it does not
  // admit there, where it takes one.
  readonly placement: (args: ReadPlacementArgs) => void;
  // Whether keeping a store in `location` rests on a safeguard the store gives the law, the app's
  // data being where `storage` is.
  readonly keepsUnderSafeguard: (storage: DataLocation, location: DataLocation) => boolean;
  // What the law says of the store, given the safeguard the store gives it.
  readonly store: (storage: PlacedStore, store: PlacedStore) => LawStatements[Name]["store"];
  // What it says of the export of a person who has those categories and decisions.
  readonly export: (
    args: ExportArgs<ToldUnder<Values>, DecisionUnder<Ground>>,
  ) => LawStatements[Name]["export"];
  readonly record: LawStatements[Name]["record"];
  // What data kept in an unknown place may have been transferred out of, with the article that asks
  // the record to say so; `null` for a law that has no rule on transfers.
  readonly transferred: string | null;
  readonly findings: readonly InventoryFindingKind[];
}

/**
 * A law as the app is under it: what it says of a category and a decision as the app declares
 * them, of which it reads what the declaration gives under its own name.
 */
export interface Law<Name extends PrivacyLaw = PrivacyLaw> {
  readonly name: Name;
  readonly fields: readonly LawField[];
  readonly optional: readonly OptionalField[];
  readonly ownName: readonly OwnNameField[];
  readonly specialKinds: readonly PersonalDataKind[];
  readonly conditionForBasis: boolean;
  readonly undisclosedKinds: readonly PersonalDataKind[];
  readonly exportedAlone: boolean;
  readonly norms: LawNorms;
  readonly claims: readonly string[];
  readonly undeclared: unknown;
  readonly readCategory: (args: ReadCategoryArgs) => unknown;
  readonly takesGround: (categories: readonly DeclaredPersonalCategory[]) => boolean;
  readonly readDecision: (args: ReadDecisionArgs) => unknown;
  readonly keeps: (category: DeclaredPersonalCategory) => KeptUnderLaw;
  readonly ends: (category: DeclaredPersonalCategory) => string | null;
  readonly weighed: readonly string[];
  readonly objectable: (category: DeclaredPersonalCategory) => boolean;
  readonly pendsObjection: (category: DeclaredPersonalCategory) => boolean;
  readonly category: (category: ToldCategory) => LawStatements[Name]["category"];
  readonly decision: (decision: DeclaredDecision) => LawStatements[Name]["decision"];
  readonly takesSafeguard: (country: CountryCode) => boolean;
  readonly recipient: (args: ReadRecipientArgs) => LawStatements[Name]["recipient"];
  readonly recipientCategory: (
    category: DeclaredPersonalCategory | undefined,
  ) => LawStatements[Name]["recipientCategory"];
  readonly storeSafeguard: (args: ReadStoreSafeguardArgs) => void;
  readonly placement: (args: ReadPlacementArgs) => void;
  readonly keepsUnderSafeguard: (storage: DataLocation, location: DataLocation) => boolean;
  readonly store: (storage: PlacedStore, store: PlacedStore) => LawStatements[Name]["store"];
  readonly export: (args: ExportArgs) => LawStatements[Name]["export"];
  readonly record: LawStatements[Name]["record"];
  // What data kept in an unknown place may have been transferred out of, with the article that asks
  // the record to say so; `null` for a law that has no rule on transfers.
  readonly transferred: string | null;
  readonly findings: readonly InventoryFindingKind[];
}

export interface LawOfFunction {
  <Name extends PrivacyLaw, Values, Ground>(
    name: Name,
    reading: LawReading<Name, Values, Ground>,
  ): Law<Name>;
}

// The law of that name: each thing it is asked of a category or a decision, it reads as the
// declaration gave it under its name.
export const lawOf: LawOfFunction = <Name extends PrivacyLaw, Values, Ground>(
  name: Name,
  reading: LawReading<Name, Values, Ground>,
) => {
  const seen = ({ under, ...category }: DeclaredPersonalCategory): CategoryUnder<Values> => ({
    ...category,
    ...(under[name] as Values),
  });
  const told = (category: ToldCategory): ToldUnder<Values> => ({
    ...seen(category),
    survives: category.survives,
  });
  const decided = ({ under, ...decision }: DeclaredDecision): DecisionUnder<Ground> => ({
    ...decision,
    ground: under[name] as Ground,
  });
  return {
    ...reading,
    name,
    takesGround: (categories) => reading.takesGround(categories.map(seen)),
    readDecision: ({ categories, ...args }) =>
      reading.readDecision({ ...args, categories: categories.map(seen) }),
    keeps: (category) => reading.keeps(seen(category)),
    ends: (category) => reading.ends(seen(category)),
    objectable: (category) => reading.objectable(seen(category)),
    pendsObjection: (category) => reading.pendsObjection(seen(category)),
    category: (category) => reading.category(told(category)),
    decision: (decision) => reading.decision(decided(decision)),
    recipientCategory: (category) =>
      reading.recipientCategory(category === undefined ? undefined : seen(category)),
    export: ({ categories, decisions }) =>
      reading.export({
        categories: { all: categories.all.map(told), declared: categories.declared.map(told) },
        decisions: decisions.map(decided),
      }),
  };
};

export interface UnderLawsFunction {
  <Told>(laws: readonly Law[], tell: (law: Law) => Told): { readonly [Name in PrivacyLaw]: Told };
}

// What each law says of one thing, by the law's name.
export const underLaws: UnderLawsFunction = <Told>(
  laws: readonly Law[],
  tell: (law: Law) => Told,
) =>
  Object.fromEntries(laws.map((law) => [law.name, tell(law)])) as {
    readonly [Name in PrivacyLaw]: Told;
  };

export interface StatedUnderFunction {
  <Subject extends LawSubject>(
    laws: readonly Law[],
    state: <Name extends PrivacyLaw>(law: Law<Name>) => LawStatements[Name][Subject],
  ): AppLawStatements<Subject>;
}

// As `underLaws`, of what each law says in its own types.
export const statedUnder: StatedUnderFunction = <Subject extends LawSubject>(
  laws: readonly Law[],
  state: <Name extends PrivacyLaw>(law: Law<Name>) => LawStatements[Name][Subject],
) => {
  const told: object = underLaws(laws, state);
  return told as AppLawStatements<Subject>;
};

export interface SaidUnderFunction {
  <Said extends { readonly [Name in PrivacyLaw]?: unknown }>(
    said: Said,
    laws: readonly Law[],
  ): Said;
}

// What `said` holds of `laws` alone, by the law's name: none of a law it does not name.
export const saidUnder: SaidUnderFunction = (said, laws) => {
  const names = new Set<string>(laws.map(({ name }) => name));
  return Object.fromEntries(
    Object.entries(said).filter(([name]) => names.has(name)),
  ) as typeof said;
};

export interface ToldDecision extends Omit<DeclaredDecision, "under"> {
  readonly laws: AppLawStatements<"decision">;
}

export interface DecisionUnderLawsFunction {
  (laws: readonly Law[], decision: DeclaredDecision): ToldDecision;
}

// A decision as an export and the record tell it: what allows it is each law's to say.
export const decisionUnderLaws: DecisionUnderLawsFunction = (laws, decision) => {
  const { under: _under, ...told } = decision;
  return { ...told, laws: statedUnder<"decision">(laws, (law) => law.decision(decision)) };
};
