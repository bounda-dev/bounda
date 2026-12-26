import type { ExportedRight } from "../../modules/gdpr.ts";
import type { LegalBasis, SpecificPurpose } from "../../modules/personal-data.ts";
import { erasureExemptionsOf, type GdprReading, type GdprValues } from "./gdpr-declaration.ts";
import type { CategoryUnder } from "./law.ts";

type Category = CategoryUnder<GdprValues>;

interface CategoryTestFunction {
  (category: Category): boolean;
}

const onBases =
  (...bases: readonly LegalBasis[]) =>
  ({ basis }: Category): boolean =>
    bases.includes(basis as LegalBasis);

// Consent, or special categories of data on explicit consent, which the GDPR treats alike for
// withdrawal (article 7(3)) and portability (article 20(1)(a)), whatever the basis.
export const onConsent: CategoryTestFunction = (category) =>
  category.basis === "consent" || category.special?.condition === "explicit-consent";

const processedFor =
  (...purposes: readonly SpecificPurpose[]) =>
  (category: Category): boolean =>
    category.processedFor.some((purpose) => purposes.includes(purpose));

const forResearch = processedFor("scientific-or-historical-research", "statistics");

// Research or statistics on any basis but `public-task`: article 21(6) spares only a task carried
// out for reasons of public interest.
export const researched: CategoryTestFunction = (category) =>
  category.basis !== "public-task" && forResearch(category);

// The categories a right reaches: the declared ones it holds on.
const reaching = (
  { declared }: { readonly declared: readonly Category[] },
  holds: CategoryTestFunction,
): string[] => declared.filter(holds).map(({ name }) => name);

const optional = (right: ExportedRight & { readonly categories: readonly string[] }) =>
  right.categories.length === 0 ? [] : [right];

export interface GdprRightsFunction {
  (...args: Parameters<GdprReading["export"]>): readonly ExportedRight[];
}

export const gdprRights: GdprRightsFunction = ({ categories, decisions }) => {
  const intervention = [
    ...new Set(
      decisions.filter(({ ground }) => ground !== "law").flatMap((decision) => decision.categories),
    ),
  ];
  return [
    { right: "access", article: "15", categories: null },
    { right: "rectification", article: "16", categories: null },
    {
      right: "erasure",
      article: "17",
      categories: categories.all
        .filter((category) => erasureExemptionsOf(category).length === 0)
        .map(({ name }) => name),
    },
    { right: "restriction", article: "18", categories: null },
    ...optional({
      right: "portability",
      article: "20",
      categories: reaching(
        categories,
        (category) => onConsent(category) || onBases("contract")(category),
      ),
    }),
    {
      right: "objection",
      article: "21(1)",
      categories: reaching(categories, onBases("public-task", "legitimate-interests")),
    },
    ...optional({
      right: "objection-to-direct-marketing",
      article: "21(2)",
      categories: reaching(categories, processedFor("direct-marketing")),
    }),
    ...optional({
      right: "objection-to-research-or-statistics",
      article: "21(6)",
      categories: reaching(categories, researched),
    }),
    ...optional({
      right: "withdraw-consent",
      article: "7(3)",
      categories: reaching(categories, onConsent),
    }),
    ...optional({ right: "human-intervention", article: "22(3)", categories: intervention }),
    { right: "complaint", article: "77", categories: null },
  ];
};
