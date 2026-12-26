import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  AUTOMATED_DECISION_GROUNDS,
  type AutomatedDecisionGround,
  CRIMINAL_DATA_AUTHORITIES,
  type CriminalDataAuthority,
  DECIDABLE_CONDITIONS,
  LEGAL_BASES,
  type LegalBasis,
  SPECIAL_CATEGORY_CONDITIONS,
  type SpecialCategoryCondition,
} from "../../modules/personal-data.ts";
import { type DeclaredValues, readCategoryOf } from "./declaration.ts";
import type { LawReading } from "./law.ts";

export type GdprValues = DeclaredValues<
  LegalBasis,
  SpecialCategoryCondition,
  CriminalDataAuthority
>;

export type GdprReading = LawReading<"gdpr", GdprValues, AutomatedDecisionGround>;

export const gdprReadCategory: GdprReading["readCategory"] = readCategoryOf({
  bases: LEGAL_BASES,
  conditions: SPECIAL_CATEGORY_CONDITIONS,
  authorities: CRIMINAL_DATA_AUTHORITIES,
  research: "89(1)",
});

export const gdprReadDecision: GdprReading["readDecision"] = ({
  ground,
  measures,
  categories,
  at,
}) => {
  if (!AUTOMATED_DECISION_GROUNDS.includes(ground as AutomatedDecisionGround)) {
    throw new ConfigurationError(
      `${at} must name its ground, one of ${describeNames(AUTOMATED_DECISION_GROUNDS)}`,
    );
  }
  const special = categories.flatMap(({ name: category, special: data }) =>
    data === null ? [] : [{ category, ...data }],
  );
  const unallowed = special.find(({ condition }) => !DECIDABLE_CONDITIONS.includes(condition));
  if (unallowed !== undefined) {
    throw new ConfigurationError(
      `${at} decides on special categories of data of "${unallowed.category}", processed on "${unallowed.condition}"; article 22(4) allows it only on ${describeNames(DECIDABLE_CONDITIONS)}`,
    );
  }
  if (special.length > 0 && measures === undefined) {
    throw new ConfigurationError(
      `${at} decides on special categories of data and must give the measures that safeguard the person, in words for them (article 22(4))`,
    );
  }
  return ground as AutomatedDecisionGround;
};
