import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  AUTOMATED_DECISION_GROUNDS,
  type AutomatedDecisionGround,
  CRIMINAL_DATA_AUTHORITIES,
  type CriminalOffenceData,
  DECIDABLE_CONDITIONS,
  type DeclaredErasureExemption,
  ERASURE_EXEMPTIONS,
  type ErasureExemption,
  LEGAL_BASES,
  type LegalBasis,
  SPECIAL_CATEGORY_CONDITIONS,
  SPECIFIC_PURPOSES,
  type SpecialCategoryCondition,
  type SpecialCategoryData,
  type SpecificPurpose,
} from "../../modules/personal-data.ts";
import {
  CRIMINAL_DATA_KINDS,
  type PersonalDataKind,
  SPECIAL_CATEGORY_KINDS,
} from "../../modules/personal-data-kind.ts";
import { isRecord } from "../shared/merge-fields.ts";
import type { LawReading } from "./law.ts";

// What the GDPR reads of a category: each `null` for what it declares none of, as the default one.
export interface GdprValues {
  readonly basis: LegalBasis | null;
  // Its condition of article 9(2), where it holds special categories of data.
  readonly special: SpecialCategoryData | null;
  // Its authority of article 10, where it holds data on criminal convictions and offences.
  readonly criminal: CriminalOffenceData | null;
  // The exemption from erasure it claims itself.
  readonly erasureExemption: DeclaredErasureExemption | null;
}

export type GdprReading = LawReading<"gdpr", GdprValues, AutomatedDecisionGround>;

interface GroundArgs {
  // What the category gives as its `special` or its `criminal`.
  readonly given: unknown;
  readonly holds: readonly PersonalDataKind[];
  readonly at: string;
}

const heldAmong = (
  holds: readonly PersonalDataKind[],
  kinds: readonly PersonalDataKind[],
): readonly PersonalDataKind[] => holds.filter((kind) => kinds.includes(kind));

const specialOf = ({ given, holds, at }: GroundArgs): SpecialCategoryData | null => {
  const held = heldAmong(holds, SPECIAL_CATEGORY_KINDS);
  if (held.length === 0) {
    if (given === undefined) return null;
    throw new ConfigurationError(
      `${at} gives special, while its holds names no special category of data (article 9): leave special out, or add to holds what it contains, at least one of ${describeNames(SPECIAL_CATEGORY_KINDS)}`,
    );
  }
  const condition = isRecord(given) ? given.condition : undefined;
  if (!SPECIAL_CATEGORY_CONDITIONS.includes(condition as SpecialCategoryCondition)) {
    throw new ConfigurationError(
      `${at} holds ${describeNames(held)}, special categories of data (article 9), and must name in special: { condition } the condition of article 9(2) it processes them on, one of ${describeNames(SPECIAL_CATEGORY_CONDITIONS)}`,
    );
  }
  return { condition: condition as SpecialCategoryCondition };
};

const criminalOf = ({ given, holds, at }: GroundArgs): CriminalOffenceData | null => {
  const held = heldAmong(holds, CRIMINAL_DATA_KINDS);
  if (held.length === 0) {
    if (given === undefined) return null;
    throw new ConfigurationError(
      `${at} gives criminal, while its holds names no ${describeNames(CRIMINAL_DATA_KINDS)} (article 10): leave criminal out, or add them to holds`,
    );
  }
  const authority = isRecord(given) ? given.authority : undefined;
  if (!CRIMINAL_DATA_AUTHORITIES.includes(authority as CriminalOffenceData["authority"])) {
    throw new ConfigurationError(
      `${at} holds ${describeNames(held)} and must name in criminal: { authority } the authority of article 10 it processes them under, one of ${describeNames(CRIMINAL_DATA_AUTHORITIES)}`,
    );
  }
  return { authority: authority as CriminalOffenceData["authority"] };
};

const ARCHIVAL: readonly SpecificPurpose[] = SPECIFIC_PURPOSES.filter(
  (purpose) => purpose !== "direct-marketing",
);

const DECLARED_EXEMPTIONS: readonly DeclaredErasureExemption[] = [
  "public-health",
  "archiving-research-or-statistics",
];

const serves = (processedFor: readonly SpecificPurpose[], purposes: readonly SpecificPurpose[]) =>
  processedFor.some((purpose) => purposes.includes(purpose));

interface ExemptionArgs {
  readonly basis: LegalBasis;
  readonly special: SpecialCategoryData | null;
  readonly processedFor: readonly SpecificPurpose[];
  readonly declared: unknown;
  readonly at: string;
}

const declaredExemptionOf = ({
  basis,
  special,
  processedFor,
  declared,
  at,
}: ExemptionArgs): DeclaredErasureExemption | null => {
  if (declared === undefined) return null;
  if (!DECLARED_EXEMPTIONS.includes(declared as DeclaredErasureExemption)) {
    throw new ConfigurationError(
      `${at} must name as its erasureExemption one of ${describeNames(DECLARED_EXEMPTIONS)}`,
    );
  }
  if (basis === "consent") {
    throw new ConfigurationError(
      `${at} is on consent, which a withdrawal leaves without a basis to keep it on, and cannot claim an erasureExemption`,
    );
  }
  if (
    declared === "public-health" &&
    special?.condition !== "health-or-social-care" &&
    special?.condition !== "public-health"
  ) {
    throw new ConfigurationError(
      `${at} claims public-health (article 17(3)(c)), which needs special categories of data on health-or-social-care or public-health`,
    );
  }
  if (declared === "archiving-research-or-statistics" && !serves(processedFor, ARCHIVAL)) {
    throw new ConfigurationError(
      `${at} claims archiving-research-or-statistics (article 17(3)(d)), which needs one of ${describeNames(ARCHIVAL)} in processedFor`,
    );
  }
  return declared as DeclaredErasureExemption;
};

export interface ErasureExemptionsOfFunction {
  (
    category: Pick<GdprValues, "basis" | "special" | "erasureExemption">,
  ): readonly ErasureExemption[];
}

/**
 * What article 17(3) spares from erasure, in its order, as the declaration shows it: its basis
 * (b), its condition of article 9(2) where it states the necessity itself (c, e), and what it
 * claims (c, d). Nothing on consent, whose withdrawal leaves no basis to keep it on (article
 * 17(1)(b)), nor of the default category, which declares none.
 */
export const erasureExemptionsOf: ErasureExemptionsOfFunction = ({
  basis,
  special,
  erasureExemption,
}) => {
  if (basis === "consent") return [];
  const held = new Set<ErasureExemption>();
  if (basis === "legal-obligation" || basis === "public-task") held.add(basis);
  if (special?.condition === "public-health" || erasureExemption === "public-health") {
    held.add("public-health");
  }
  if (erasureExemption === "archiving-research-or-statistics") held.add(erasureExemption);
  if (special?.condition === "legal-claims") held.add("legal-claims");
  return ERASURE_EXEMPTIONS.filter((exemption) => held.has(exemption));
};

export const gdprReadCategory: GdprReading["readCategory"] = ({
  written,
  holds,
  processedFor,
  at,
}) => {
  if (!LEGAL_BASES.includes(written.basis as LegalBasis)) {
    throw new ConfigurationError(`${at} must name its basis, one of ${describeNames(LEGAL_BASES)}`);
  }
  const basis = written.basis as LegalBasis;
  const special = specialOf({ given: written.special, holds, at });
  const criminal = criminalOf({ given: written.criminal, holds, at });
  if (
    special?.condition === "archiving-research-or-statistics" &&
    !serves(processedFor, ARCHIVAL)
  ) {
    throw new ConfigurationError(
      `${at} holds special categories of data on archiving-research-or-statistics and must name the purpose of article 89(1) it serves in processedFor, one of ${describeNames(ARCHIVAL)}`,
    );
  }
  const erasureExemption = declaredExemptionOf({
    basis,
    special,
    processedFor,
    declared: written.erasureExemption,
    at,
  });
  const exemptions = erasureExemptionsOf({ basis, special, erasureExemption });
  if (exemptions.length > 0 && special?.condition === "explicit-consent") {
    throw new ConfigurationError(
      `${at} is kept past a forgetting (${exemptions.join(", ")}), and cannot rest its special categories of data on explicit-consent, which a withdrawal ends`,
    );
  }
  if (exemptions.length > 0 && processedFor.includes("direct-marketing")) {
    throw new ConfigurationError(
      `${at} is kept past a forgetting (${exemptions.join(", ")}), and cannot be processed for direct-marketing, which an objection stops at once (article 21(3))`,
    );
  }
  return { basis, special, criminal, erasureExemption };
};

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
