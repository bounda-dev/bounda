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
import type {
  CountryCode,
  GdprRecipient,
  RecipientKind,
  StoreSafeguard,
  TransferSafeguard,
} from "../../modules/recipient.ts";
import type {
  DeclaredDecision,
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

/**
 * What a privacy law says of what the exports, the record of processing and the recipients' lists
 * tell: the one place that knows its articles, its bases and its territory for them.
 */
export interface Law {
  readonly name: PrivacyLaw;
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
