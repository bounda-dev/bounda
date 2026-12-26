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
  // Under no law every law would let everything be kept: an app is always under one.
  if (laws.length === 0) throw new Error("what a forgetting keeps was asked of no law");
  const kept = laws.map((law) => law.keeps(category));
  // What one law requires kept stays whatever the others say; what none requires stays only
  // while every one of them lets it.
  const obliged = kept.some((law) => law.obliged);
  return {
    request: obliged || kept.every(({ request }) => request),
    objection: obliged || kept.every(({ objection }) => objection),
    tenant: obliged,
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

export interface ContradictionFunction {
  (laws: readonly Law[], category: DeclaredPersonalCategory): string | null;
}

// What the laws say of the category that cannot both hold, in words that follow its name: one
// requires it kept while another has it end whatever keeps it, and no rule says which gives way.
// `null` when they agree. A law that does both refuses the category itself.
export const contradiction: ContradictionFunction = (laws, category) => {
  const requiring = laws.filter((law) => law.keeps(category).obliged);
  const ending = laws.flatMap((law) => {
    const why = requiring.includes(law) ? null : law.ends(category);
    return why === null ? [] : [`under ${law.name} ${why}`];
  });
  return requiring.length === 0 || ending.length === 0
    ? null
    : `must be kept under ${requiring.map(({ name }) => name).join(" and ")}, while ${ending.join(", and ")}: declare two categories`;
};

export interface UnkeptArgs {
  readonly laws: readonly Law[];
  readonly category: DeclaredPersonalCategory;
  // What the declaration gives each law as the category's `erasureExemption`.
  readonly claimed: (law: Law) => unknown;
}

export interface UnkeptFunction {
  (args: UnkeptArgs): string | null;
}

// What an exemption claimed under some laws comes to nothing by, in words that follow the
// category's name: a law it leaves out, since it has not the word, that does not keep the category
// itself, while none requires it kept. `null` when a forgetting keeps what the claim says it does.
export const unkept: UnkeptFunction = ({ laws, category, claimed }) => {
  const claiming = laws.filter((law) => claimed(law) !== undefined);
  if (claiming.length === 0 || laws.some((law) => law.keeps(category).obliged)) return null;
  const erasing = laws.filter((law) => !claiming.includes(law) && !law.keeps(category).request);
  if (erasing.length === 0) return null;
  const names = erasing.map(({ name }) => name).join(" and ");
  return `claims an erasureExemption under ${claiming.map(({ name }) => name).join(" and ")}, while ${names} ${erasing.length === 1 ? "does" : "do"} not keep it, so a forgetting erases it: declare what keeps it under ${names}, or leave erasureExemption out`;
};
