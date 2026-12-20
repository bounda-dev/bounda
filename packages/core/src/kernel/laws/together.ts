import type { DeclaredPersonalCategory } from "../personal-data/categories.ts";
import type { Law } from "./law.ts";

/**
 * What the laws the app is under leave of a category once its person is forgotten.
 */
export interface Survival {
  // Whether it outlives a forgetting on request, and one after an objection the app upheld.
  readonly request: boolean;
  readonly objection: boolean;
  // Whether forgetting the tenant destroys it only when told to.
  readonly tenant: boolean;
}

export interface SurvivesFunction {
  (laws: readonly Law[], category: DeclaredPersonalCategory): Survival;
}

export const survives: SurvivesFunction = (laws, category) => {
  const kept = laws.map((law) => law.keeps(category));
  return {
    request: kept.every(({ request }) => request),
    objection: kept.every(({ objection }) => objection),
    tenant: kept.some(({ obliged }) => obliged),
  };
};

export interface LawsTestFunction {
  (laws: readonly Law[], category: DeclaredPersonalCategory): boolean;
}

// Whether an objection some law gives the person reaches the category.
export const objectable: LawsTestFunction = (laws, category) =>
  laws.some((law) => law.objectable(category));

// Whether some law weighs such an objection for it, so that it can be held while it is.
export const pendsObjection: LawsTestFunction = (laws, category) =>
  laws.some((law) => law.pendsObjection(category));
