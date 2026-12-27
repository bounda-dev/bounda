import type { AcceptedDeclaration } from "../../adapter/storage/accepted-declaration-store.ts";
import { describeNames } from "../../config/ports.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import { heldAmong } from "../laws/declaration.ts";
import type { Law } from "../laws/law.ts";
import { kindsEverIn } from "./accepted-declaration.ts";
import type { CategoryNames } from "./categories.ts";

export interface MixedFunction {
  (
    laws: readonly Law[],
    holds: readonly PersonalDataKind[],
  ): { readonly law: Law; readonly why: string } | null;
}

// The first law that never discloses some of what a category in use holds and may disclose the
// rest, with what is wrong with it, in words that follow the category's name.
export const mixed: MixedFunction = (laws, holds) => {
  for (const law of laws) {
    const undisclosed = heldAmong(holds, law.undisclosedKinds);
    const others = holds.filter((kind) => !law.undisclosedKinds.includes(kind));
    if (undisclosed.length === 0 || others.length === 0) continue;
    return {
      law,
      why: `holds ${describeNames(undisclosed)}, which ${law.name} never discloses in an export, beside ${describeNames(others)}: declare two categories`,
    };
  }
  return null;
};

export interface UndisclosedUnderArgs {
  readonly categories: CategoryNames;
  // The laws an export is asked under.
  readonly laws: readonly Law[];
  // The kinds the database recorded each category ever held.
  readonly recorded?: AcceptedDeclaration["kinds"];
}

export interface Undisclosed {
  // By what the category holds as the app declares it.
  now(category: string): boolean;
  // By what it ever held: for a value the app does not say is in it today, or a text that may quote
  // one, of a kind the category dropped since.
  ever(category: string): boolean;
}

export interface UndisclosedUnderFunction {
  (args: UndisclosedUnderArgs): Undisclosed | null;
}

// Whether an export under `laws` holds back what is in a category: one that holds any kind some of
// them never discloses, and one only newer code declares, as nobody here can say what it holds.
// `null` where none of them has such a rule.
export const undisclosedUnder: UndisclosedUnderFunction = ({ categories, laws, recorded }) => {
  const kinds = laws.flatMap((law) => law.undisclosedKinds);
  if (kinds.length === 0) return null;
  const now = (name: string): boolean => {
    const category = categories.of(name);
    return category === undefined || heldAmong(category.holds, kinds).length > 0;
  };
  const never = new Set<string>(kinds);
  return {
    now,
    ever: (name) => now(name) || kindsEverIn(recorded, name).some((kind) => never.has(kind)),
  };
};
