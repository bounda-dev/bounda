import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  CCPA_BASES,
  CCPA_DECISION_SUBJECTS,
  CCPA_ERASURE_EXEMPTIONS,
  CCPA_SENSITIVE_KINDS,
  type CcpaBasis,
  type CcpaDecisionSubject,
  type CcpaErasureExemption,
  type CcpaSensitiveKind,
} from "../../modules/ccpa.ts";
import type { SpecificPurpose } from "../../modules/personal-data.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import { serves } from "./declaration.ts";
import type { LawReading } from "./law.ts";

export interface CcpaValues {
  readonly basis: CcpaBasis | null;
  readonly erasureExemption: CcpaErasureExemption | null;
}

// Of a decision it reads what it is about, in the place of the ground it asks for none of.
export type CcpaReading = LawReading<"ccpa", CcpaValues, CcpaDecisionSubject>;

export interface CcpaSensitiveInFunction {
  (holds: readonly PersonalDataKind[] | null): readonly CcpaSensitiveKind[];
}

// A number of an account is sensitive only with what opens it.
export const ccpaSensitiveIn: CcpaSensitiveInFunction = (holds) =>
  CCPA_SENSITIVE_KINDS.filter(
    (kind) =>
      holds?.includes(kind) && (kind !== "bank-or-card-numbers" || holds.includes("credentials")),
  );

const RESEARCH: readonly SpecificPurpose[] = ["scientific-or-historical-research", "statistics"];

export const ccpaReadCategory: CcpaReading["readCategory"] = ({
  written,
  holds,
  processedFor,
  at,
}) => {
  const sensitive = ccpaSensitiveIn(holds);
  if (sensitive.length > 0 && processedFor.includes("inferring-characteristics")) {
    throw new ConfigurationError(
      `${at} holds ${describeNames(sensitive)}, sensitive personal information (section 1798.140(ae)), and is processed for inferring-characteristics, which gives the person a right to limit it that Bounda has no way for yet (section 1798.121): infer from a category that holds none, or leave inferring-characteristics out`,
    );
  }
  const basis = CCPA_BASES.find((word) => word === written.basis) ?? null;
  if (basis === null && written.basis !== undefined) {
    throw new ConfigurationError(
      `${at} must name as its basis ${describeNames(CCPA_BASES)}, the only one ccpa reads, or leave it out`,
    );
  }
  if (written.erasureExemption === undefined) return { basis, erasureExemption: null };
  const erasureExemption = CCPA_ERASURE_EXEMPTIONS.find(
    (word) => word === written.erasureExemption,
  );
  if (erasureExemption === undefined) {
    throw new ConfigurationError(
      `${at} must name as its erasureExemption one of ${describeNames(CCPA_ERASURE_EXEMPTIONS)}`,
    );
  }
  if (erasureExemption === "consented-research" && !serves(processedFor, RESEARCH)) {
    throw new ConfigurationError(
      `${at} claims consented-research (section 1798.105(d)(6)), which needs one of ${describeNames(RESEARCH)} in processedFor`,
    );
  }
  return { basis, erasureExemption };
};

export const ccpaReadDecision: CcpaReading["readDecision"] = ({ about, at }) => {
  const subject = CCPA_DECISION_SUBJECTS.find((word) => word === about);
  if (subject === undefined) {
    throw new ConfigurationError(
      `${at} must say in about what it decides, one of ${describeNames(CCPA_DECISION_SUBJECTS)}`,
    );
  }
  return subject;
};
