import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  LGPD_BASES,
  LGPD_CONDITIONS,
  LGPD_ERASURE_EXEMPTIONS,
  LGPD_SENSITIVE_KINDS,
  type LgpdBasis,
  type LgpdErasureExemption,
  type LgpdSpecialData,
} from "../../modules/lgpd.ts";
import type { SpecificPurpose } from "../../modules/personal-data.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { heldAmong, serves } from "./declaration.ts";
import type { LawReading } from "./law.ts";

export interface LgpdValues {
  // `null` where it holds sensitive data, whose condition of article 11 stands in for it.
  readonly basis: LgpdBasis | null;
  readonly special: LgpdSpecialData | null;
  readonly erasureExemption: LgpdErasureExemption | null;
}

export type LgpdReading = LawReading<"lgpd", LgpdValues, null>;

type ReadArgs = Parameters<LgpdReading["readCategory"]>[0];

// What a research body studies for (article 5(XVIII)), which archiving is not.
const RESEARCH: readonly SpecificPurpose[] = ["scientific-or-historical-research", "statistics"];

const groundOf = ({ written, holds, at }: ReadArgs): Pick<LgpdValues, "basis" | "special"> => {
  const held = heldAmong(holds, LGPD_SENSITIVE_KINDS);
  if (held.length > 0) {
    const given = isRecord(written.special) ? written.special.condition : undefined;
    const condition = LGPD_CONDITIONS.find((word) => word === given);
    if (condition === undefined) {
      throw new ConfigurationError(
        `${at} holds ${describeNames(held)}, sensitive personal data (article 5(II)), and must name in special: { condition } the condition of article 11 it processes them on, one of ${describeNames(LGPD_CONDITIONS)}`,
      );
    }
    return { basis: null, special: { condition } };
  }
  if (written.special !== undefined) {
    throw new ConfigurationError(
      `${at} gives special, while its holds names no sensitive personal data (article 5(II)): leave special out, or add to holds what it contains, at least one of ${describeNames(LGPD_SENSITIVE_KINDS)}`,
    );
  }
  const basis = LGPD_BASES.find((word) => word === written.basis);
  if (basis === undefined) {
    throw new ConfigurationError(`${at} must name its basis, one of ${describeNames(LGPD_BASES)}`);
  }
  return { basis, special: null };
};

export const lgpdReadCategory: LgpdReading["readCategory"] = (args) => {
  const { written, processedFor, at } = args;
  const ground = groundOf(args);
  if (written.erasureExemption === undefined) return { ...ground, erasureExemption: null };
  const erasureExemption = LGPD_ERASURE_EXEMPTIONS.find(
    (word) => word === written.erasureExemption,
  );
  if (erasureExemption === undefined) {
    throw new ConfigurationError(
      `${at} must name as its erasureExemption one of ${describeNames(LGPD_ERASURE_EXEMPTIONS)}`,
    );
  }
  if (ground.basis === "consent" || ground.special?.condition === "explicit-consent") {
    throw new ConfigurationError(
      `${at} is on consent, which a withdrawal ends, and cannot claim an erasureExemption`,
    );
  }
  if (!serves(processedFor, RESEARCH)) {
    throw new ConfigurationError(
      `${at} claims research-body (article 16(II)), which needs one of ${describeNames(RESEARCH)} in processedFor`,
    );
  }
  return { ...ground, erasureExemption };
};
