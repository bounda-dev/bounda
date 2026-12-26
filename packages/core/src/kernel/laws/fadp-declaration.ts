import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  FADP_AUTOMATED_DECISION_GROUNDS,
  FADP_BASES,
  FADP_ERASURE_EXEMPTIONS,
  type FadpAutomatedDecisionGround,
  type FadpBasis,
  type FadpErasureExemption,
} from "../../modules/fadp.ts";
import { ARCHIVAL, serves } from "./declaration.ts";
import type { LawReading } from "./law.ts";

export interface FadpValues {
  readonly basis: FadpBasis | null;
  readonly erasureExemption: FadpErasureExemption | null;
}

export type FadpReading = LawReading<"fadp", FadpValues, FadpAutomatedDecisionGround | null>;

export const fadpReadCategory: FadpReading["readCategory"] = ({ written, processedFor, at }) => {
  const basis = FADP_BASES.find((word) => word === written.basis) ?? null;
  if (basis === null && written.basis !== undefined) {
    throw new ConfigurationError(
      `${at} must name as its basis one of ${describeNames(FADP_BASES)}, or leave it out`,
    );
  }
  const erasureExemption =
    FADP_ERASURE_EXEMPTIONS.find((word) => word === written.erasureExemption) ?? null;
  if (erasureExemption === null) {
    if (written.erasureExemption === undefined) return { basis, erasureExemption };
    throw new ConfigurationError(
      `${at} must name as its erasureExemption one of ${describeNames(FADP_ERASURE_EXEMPTIONS)}`,
    );
  }
  if (basis === "consent") {
    throw new ConfigurationError(
      `${at} is on consent, which a withdrawal leaves without a basis to keep it on, and cannot claim an erasureExemption`,
    );
  }
  if (erasureExemption === "archiving-research-or-statistics" && !serves(processedFor, ARCHIVAL)) {
    throw new ConfigurationError(
      `${at} claims archiving-research-or-statistics (article 31(2)(e)), which needs one of ${describeNames(ARCHIVAL)} in processedFor`,
    );
  }
  return { basis, erasureExemption };
};

export const fadpReadDecision: FadpReading["readDecision"] = ({ ground, at }) => {
  if (ground === undefined) return null;
  const word = FADP_AUTOMATED_DECISION_GROUNDS.find((known) => known === ground);
  if (word === undefined) {
    throw new ConfigurationError(
      `${at} must name as its ground one of ${describeNames(FADP_AUTOMATED_DECISION_GROUNDS)}, or leave it out`,
    );
  }
  return word;
};
