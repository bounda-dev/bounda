import type { ExportedRight } from "../../modules/gdpr.ts";
import type { SpecificPurpose } from "../../modules/personal-data.ts";
import { type Declared, type DeclaredValues, erasureExemptionsOf } from "./declaration.ts";
import { type DecisionUnder, type ExportArgs, exemptionsKeeping, type ToldUnder } from "./law.ts";

interface CategoryTestFunction {
  (category: Declared): boolean;
}

// Consent, or special categories of data on explicit consent, treated alike for withdrawal (article
// 7(3)) and portability (article 20(1)(a)), whatever the basis.
export const onConsent: CategoryTestFunction = (category) =>
  category.basis === "consent" || category.special?.condition === "explicit-consent";

const processedFor =
  (...purposes: readonly SpecificPurpose[]) =>
  (category: Declared): boolean =>
    category.processedFor.some((purpose) => purposes.includes(purpose));

const forResearch = processedFor("scientific-or-historical-research", "statistics");

// Research or statistics on any basis but `public-task`: article 21(6) spares only a task carried
// out for reasons of public interest.
export const researched: CategoryTestFunction = (category) =>
  category.basis !== "public-task" && forResearch(category);

export interface RightsArgs<Ground> {
  // The bases an objection of article 21(1) reaches.
  readonly weighed: readonly string[];
  // Whether the person may withdraw a consent the category rests on.
  readonly withdrawable: CategoryTestFunction;
  // The article that lets the person ask for a human to step in a decision, and in which.
  readonly intervention: {
    readonly article: string;
    readonly in: (decision: DecisionUnder<Ground>) => boolean;
  };
}

export interface RightsOfFunction {
  <Ground>(
    args: RightsArgs<Ground>,
  ): (
    held: ExportArgs<ToldUnder<DeclaredValues>, DecisionUnder<Ground>>,
  ) => readonly ExportedRight[];
}

const optional = (right: ExportedRight & { readonly categories: readonly string[] }) =>
  right.categories.length === 0 ? [] : [right];

// The rights of articles 15 to 22, each with the categories it reaches; where to complain is each
// law's own to add.
export const rightsOf: RightsOfFunction =
  ({ weighed, withdrawable, intervention }) =>
  ({ categories, decisions }) => {
    // The categories a right reaches: the declared ones it holds on.
    const reaching = (holds: CategoryTestFunction): string[] =>
      categories.declared.filter(holds).map(({ name }) => name);
    return [
      { right: "access", article: "15", categories: null },
      { right: "rectification", article: "16", categories: null },
      {
        right: "erasure",
        article: "17",
        categories: categories.all
          .filter(
            (category) => exemptionsKeeping(category, erasureExemptionsOf(category)).length === 0,
          )
          .map(({ name }) => name),
      },
      { right: "restriction", article: "18", categories: null },
      ...optional({
        right: "portability",
        article: "20",
        categories: reaching((category) => onConsent(category) || category.basis === "contract"),
      }),
      {
        right: "objection",
        article: "21(1)",
        categories: reaching(({ basis }) => basis !== null && weighed.includes(basis)),
      },
      ...optional({
        right: "objection-to-direct-marketing",
        article: "21(2)",
        categories: reaching(processedFor("direct-marketing")),
      }),
      ...optional({
        right: "objection-to-research-or-statistics",
        article: "21(6)",
        categories: reaching(researched),
      }),
      ...optional({
        right: "withdraw-consent",
        article: "7(3)",
        categories: reaching(withdrawable),
      }),
      ...optional({
        right: "human-intervention",
        article: intervention.article,
        categories: [
          ...new Set(decisions.filter(intervention.in).flatMap(({ categories: on }) => on)),
        ],
      }),
    ];
  };
