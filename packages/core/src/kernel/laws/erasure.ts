import type { ExportedErasureExemption } from "../../modules/gdpr.ts";
import type { ErasureExemption } from "../../modules/personal-data.ts";
import { type Declared, erasureExemptionsOf } from "./declaration.ts";
import type { KeptUnderLaw } from "./law.ts";
import { onConsent, researched } from "./rights.ts";

// What an upheld objection leaves to keep: data an obligation of law requires, and what legal
// claims need, which article 21(1) spares; the other exemptions rest on the very processing the
// person objected to.
const SURVIVE_OBJECTION: readonly ErasureExemption[] = ["legal-obligation", "legal-claims"];

const EXEMPTION_ARTICLES: Readonly<Record<ErasureExemption, string>> = {
  "legal-obligation": "17(3)(b)",
  "public-task": "17(3)(b)",
  "public-health": "17(3)(c)",
  "archiving-research-or-statistics": "17(3)(d)",
  "legal-claims": "17(3)(e)",
};

export interface ExemptionsToldFunction {
  (category: Declared): readonly ExportedErasureExemption[];
}

export const exemptionsTold: ExemptionsToldFunction = (category) =>
  erasureExemptionsOf(category).map((exemption) => ({
    exemption,
    article: EXEMPTION_ARTICLES[exemption],
  }));

export interface Erasure {
  readonly objectable: (category: Declared) => boolean;
  readonly pendsObjection: (category: Declared) => boolean;
  readonly ends: (category: Declared) => string | null;
  readonly keeps: (category: Declared) => KeptUnderLaw;
}

export interface ErasureOfFunction {
  // `weighed` are the bases an objection of article 21(1) reaches.
  (weighed: readonly string[]): Erasure;
}

export const erasureOf: ErasureOfFunction = (weighed) => {
  const onWeighed = ({ basis }: Declared): boolean => basis !== null && weighed.includes(basis);
  // An objection of article 21: (1), (2) or (6).
  const objectable = (category: Declared): boolean =>
    onWeighed(category) ||
    category.processedFor.includes("direct-marketing") ||
    researched(category);
  return {
    objectable,
    // Under article 21(1), which is what restricting a category while the objection is weighed asks
    // (article 18(1)(d)), but not for direct marketing, which nothing weighs.
    pendsObjection: (category) =>
      onWeighed(category) && !category.processedFor.includes("direct-marketing"),
    // A consent withdrawn (article 7(3)) and an objection to direct marketing (article 21(3)) end the
    // processing with nothing weighed. The words are those `Ends` gives in the types.
    ends: (category) => {
      if (category.basis === "consent") return "it is on consent, which a withdrawal ends";
      if (onConsent(category)) {
        return "its special categories of data rest on explicit-consent, which a withdrawal ends";
      }
      return category.processedFor.includes("direct-marketing")
        ? "it is processed for direct-marketing, which an objection stops at once"
        : null;
    },
    keeps: (category) => {
      const exemptions = erasureExemptionsOf(category);
      return {
        obliged: category.basis === "legal-obligation",
        request: exemptions.length > 0,
        objection: objectable(category)
          ? exemptions.some((exemption) => SURVIVE_OBJECTION.includes(exemption))
          : exemptions.length > 0,
      };
    },
  };
};
