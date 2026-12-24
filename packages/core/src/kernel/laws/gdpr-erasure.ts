import type { ErasureExemption } from "../../modules/personal-data.ts";
import { erasureExemptionsOf, type GdprReading } from "./gdpr-declaration.ts";
import { onConsent, researched } from "./gdpr-rights.ts";

// What an upheld objection leaves to keep: data an obligation of law requires, and what legal
// claims need, which article 21(1) spares; the other exemptions rest on the very processing the
// person objected to.
const SURVIVE_OBJECTION: readonly ErasureExemption[] = ["legal-obligation", "legal-claims"];

// An objection of article 21: (1), (2) or (6).
export const gdprObjectable: GdprReading["objectable"] = (category) =>
  category.basis === "public-task" ||
  category.basis === "legitimate-interests" ||
  category.processedFor.includes("direct-marketing") ||
  researched(category);

// Under article 21(1), which is what restricting a category while the objection is weighed asks
// (article 18(1)(d)): on `public-task` or `legitimate-interests`, but not for direct marketing,
// which nothing weighs.
export const gdprPendsObjection: GdprReading["pendsObjection"] = (category) =>
  (category.basis === "public-task" || category.basis === "legitimate-interests") &&
  !category.processedFor.includes("direct-marketing");

// A consent withdrawn (article 7(3)) and an objection to direct marketing (article 21(3)) end the
// processing with nothing weighed. The words are those `GdprEnds` gives in the types.
export const gdprEnds: GdprReading["ends"] = (category) => {
  if (category.basis === "consent") return "it is on consent, which a withdrawal ends";
  if (onConsent(category)) {
    return "its special categories of data rest on explicit-consent, which a withdrawal ends";
  }
  return category.processedFor.includes("direct-marketing")
    ? "it is processed for direct-marketing, which an objection stops at once"
    : null;
};

export const gdprKeeps: GdprReading["keeps"] = (category) => {
  const exemptions = erasureExemptionsOf(category);
  return {
    obliged: category.basis === "legal-obligation",
    request: exemptions.length > 0,
    objection: gdprObjectable(category)
      ? exemptions.some((exemption) => SURVIVE_OBJECTION.includes(exemption))
      : exemptions.length > 0,
  };
};
