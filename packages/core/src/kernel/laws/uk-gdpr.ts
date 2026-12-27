import type { GdprWithholding } from "../../modules/gdpr.ts";
import { SPECIAL_CATEGORY_KINDS } from "../../modules/personal-data-kind.ts";
import {
  RECOGNISED_LEGITIMATE_INTERESTS,
  UK_GDPR_NORMS,
  UK_SUBSTANTIAL_PUBLIC_INTERESTS,
  type UkCriminalData,
  type UkExportedRight,
  type UkSpecialCategories,
  type UkSpecialCategoryCondition,
} from "../../modules/uk-gdpr.ts";
import { DECLARED_EXEMPTIONS, specialKindsOf } from "./declaration.ts";
import { erasureOf, exemptionsTold } from "./erasure.ts";
import { type CategoryUnder, exemptionsKeeping, type Law, lawOf } from "./law.ts";
import { onConsent, rightsOf } from "./rights.ts";
import {
  criminalUnderSchedule1,
  specialUnderSchedule1,
  type UkGdprReading,
  type UkGdprValues,
  ukGdprReadCategory,
  ukGdprReadDecision,
  ukGdprTakesGround,
} from "./uk-gdpr-declaration.ts";
import { ukTransfers } from "./uk-gdpr-transfer.ts";

type Category = CategoryUnder<UkGdprValues>;

const CONDITION_ARTICLES: ReadonlyMap<UkSpecialCategoryCondition, string> = new Map([
  ["explicit-consent", "9(2)(a)"],
  ["employment-and-social-protection", "9(2)(b)"],
  ["vital-interests", "9(2)(c)"],
  ["not-for-profit-body", "9(2)(d)"],
  ["made-public", "9(2)(e)"],
  ["legal-claims", "9(2)(f)"],
  ...UK_SUBSTANTIAL_PUBLIC_INTERESTS.map((interest) => [interest, "9(2)(g)"] as const),
  ["health-or-social-care", "9(2)(h)"],
  ["public-health", "9(2)(i)"],
  ["archiving-research-or-statistics", "9(2)(j)"],
]);

const specialOf = (category: Category): UkSpecialCategories | null => {
  const kinds = specialKindsOf(category);
  if (category.special === null || kinds === null) return null;
  const { condition } = category.special;
  const schedule = specialUnderSchedule1(condition);
  return {
    kinds,
    condition,
    article: CONDITION_ARTICLES.get(condition) as string,
    paragraph: schedule?.paragraph ?? null,
    policyDocument: schedule?.policyDocument ?? null,
  };
};

const criminalOf = ({ criminal }: Category): UkCriminalData | null => {
  if (criminal === null) return null;
  const schedule = criminalUnderSchedule1(criminal.authority);
  return {
    authority: criminal.authority,
    paragraph: schedule?.paragraph ?? null,
    policyDocument: schedule?.policyDocument ?? null,
  };
};

const WITHHELD: readonly GdprWithholding[] = [{ reason: "rights-of-others", article: "15(4)" }];

const onCriminalConsent = ({ criminal }: { readonly criminal: unknown }): boolean =>
  (criminal as UkGdprValues["criminal"])?.authority === "consent";

const weighed = ["public-task", ...RECOGNISED_LEGITIMATE_INTERESTS, "legitimate-interests"];

const erasure = erasureOf(weighed);

const rights = rightsOf({
  weighed,
  withdrawable: (category) => onConsent(category) || onCriminalConsent(category),
  // Whatever the decision rests on, a law included.
  intervention: { article: "22C", in: () => true },
});

const COMPLAINTS: readonly UkExportedRight[] = [
  { right: "complaint-to-controller", article: "DPA 2018, section 164A", categories: null },
  { right: "complaint", article: "DPA 2018, section 165", categories: null },
];

export const ukGdprReading: UkGdprReading = {
  fields: ["basis", "special", "criminal", "erasureExemption", "ground", "kind"],
  optional: [],
  ownName: [],
  specialKinds: SPECIAL_CATEGORY_KINDS,
  conditionForBasis: false,
  undisclosedKinds: [],
  exportedAlone: false,
  norms: UK_GDPR_NORMS,
  claims: DECLARED_EXEMPTIONS,
  undeclared: { basis: null, special: null, criminal: null, erasureExemption: null },
  readCategory: ukGdprReadCategory,
  takesGround: ukGdprTakesGround,
  readDecision: ukGdprReadDecision,
  keeps: erasure.keeps,
  // As `UkEnds` says it in the types.
  ends: (category) =>
    erasure.ends(category) ??
    (onCriminalConsent(category)
      ? "its criminal data rest on consent, which a withdrawal ends"
      : null),
  weighed,
  objectable: erasure.objectable,
  pendsObjection: erasure.pendsObjection,
  category: (category) => ({
    basis: category.basis,
    special: specialOf(category),
    criminal: criminalOf(category),
    erasureExemptions: exemptionsKeeping(category, exemptionsTold(category)),
  }),
  decision: ({ ground }) => ({ ground }),
  takesSafeguard: ukTransfers.takesSafeguard,
  recipient: ukTransfers.recipient,
  recipientCategory: (category) => ({ basis: category?.basis ?? null }),
  storeSafeguard: ukTransfers.storeSafeguard,
  placement: ukTransfers.placement,
  keepsUnderSafeguard: ukTransfers.keepsUnderSafeguard,
  store: (storage, store) => ({ transfer: ukTransfers.storeTransfer(storage, store) }),
  export: (held) => ({ rights: [...rights(held), ...COMPLAINTS], withheld: WITHHELD }),
  record: { article: "30", withheld: WITHHELD },
  transferred: "the United Kingdom (article 30(1)(e))",
  findings: [
    "unclassified",
    "looks-personal",
    "looks-undeclared",
    "unmarkable",
    "no-basis",
    "error-text",
    "no-location",
    "void-exemption",
  ],
};

export const ukGdpr: Law<"uk-gdpr"> = lawOf("uk-gdpr", ukGdprReading);
