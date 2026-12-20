import type { DataLocation } from "../../modules/data-location.ts";
import type {
  ExportedRight,
  GdprAutomatedDecision,
  GdprCategory,
  GdprRecipientCategory,
  GdprStore,
  GdprWithholding,
} from "../../modules/gdpr.ts";
import type { PrivacyLaw } from "../../modules/law.ts";
import type { SpecificPurpose } from "../../modules/personal-data.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import type {
  CountryCode,
  GdprRecipient,
  RecipientKind,
  StoreSafeguard,
  TransferSafeguard,
} from "../../modules/recipient.ts";
import type {
  DeclaredDecision,
  DeclaredPersonalCategory,
  PersonalCategories,
  PersonalCategory,
} from "../personal-data/categories.ts";
import type { InventoryFindingKind } from "../personal-data/inventory.ts";

/**
 * Where an adapter or a store declares it keeps its data, and what allows it there.
 */
export interface PlacedStore {
  readonly location?: DataLocation | undefined;
  readonly safeguard?: StoreSafeguard | undefined;
}

export interface DeclaredReceiver {
  readonly kind: RecipientKind;
  readonly country: CountryCode;
  readonly safeguard: TransferSafeguard | undefined;
}

export interface RightsArgs {
  readonly categories: Pick<PersonalCategories, "all" | "declared">;
  // Those that decide on a category the person has data of.
  readonly decisions: readonly DeclaredDecision[];
}

export interface CheckCategoryArgs {
  // What `bounda.personal-data.ts` writes of the category where a law has a say, unchecked.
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

export interface CheckDecisionArgs {
  // What `bounda.personal-data.ts` writes as the decision's ground, unchecked.
  readonly ground: unknown;
  readonly measures: string | undefined;
  // Those it decides on, in the order the app declares them.
  readonly categories: readonly DeclaredPersonalCategory[];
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
 * What a privacy law says of personal data: the one place that knows its articles, its bases, what
 * it admits in a declaration, what it keeps past a forgetting and its territory.
 */
export interface Law {
  readonly name: PrivacyLaw;
  /**
   * Throws `ConfigurationError` for what the law does not admit of a category, which the types
   * would have refused.
   */
  readonly checkCategory: (args: CheckCategoryArgs) => void;
  // As `checkCategory`, of an automated decision.
  readonly checkDecision: (args: CheckDecisionArgs) => void;
  readonly keeps: (category: DeclaredPersonalCategory) => KeptUnderLaw;
  // Whether an objection the law gives the person reaches the category.
  readonly objectable: (category: DeclaredPersonalCategory) => boolean;
  // Whether such an objection is weighed for it, so that it can be held while it is.
  readonly pendsObjection: (category: DeclaredPersonalCategory) => boolean;
  readonly category: (category: PersonalCategory) => GdprCategory;
  readonly decision: (decision: DeclaredDecision) => GdprAutomatedDecision;
  readonly recipient: (recipient: DeclaredReceiver) => GdprRecipient;
  // `undefined` for a category the app no longer has.
  readonly recipientCategory: (category: PersonalCategory | undefined) => GdprRecipientCategory;
  readonly store: (storage: PlacedStore, store: PlacedStore) => GdprStore;
  readonly rights: (args: RightsArgs) => readonly ExportedRight[];
  readonly withheld: readonly GdprWithholding[];
  // The article that asks for the record of processing.
  readonly record: string;
  readonly findings: readonly InventoryFindingKind[];
}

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

export interface ToldDecision extends Omit<DeclaredDecision, "ground"> {
  readonly laws: { readonly gdpr: GdprAutomatedDecision };
}

export interface DecisionUnderLawsFunction {
  (laws: readonly Law[], decision: DeclaredDecision): ToldDecision;
}

// A decision as an export and the record tell it: what allows it is each law's to say.
export const decisionUnderLaws: DecisionUnderLawsFunction = (laws, decision) => {
  const { ground: _ground, ...told } = decision;
  return { ...told, laws: underLaws(laws, (law) => law.decision(decision)) };
};
