import type { ErasureExemption } from "../../modules/personal-data.ts";
import { erasureExemptionsOf } from "./gdpr-declaration.ts";
import { researched } from "./gdpr-rights.ts";
import type { Law } from "./law.ts";

// What an upheld objection leaves to keep: data an obligation of law requires, and what legal
// claims need, which article 21(1) spares; the other exemptions rest on the very processing the
// person objected to.
const SURVIVE_OBJECTION: readonly ErasureExemption[] = ["legal-obligation", "legal-claims"];

// An objection of article 21: (1), (2) or (6).
export const gdprObjectable: Law["objectable"] = (category) =>
  category.basis === "public-task" ||
  category.basis === "legitimate-interests" ||
  category.processedFor.includes("direct-marketing") ||
  researched(category);

// Under article 21(1), which is what restricting a category while the objection is weighed asks
// (article 18(1)(d)): on `public-task` or `legitimate-interests`, but not for direct marketing,
// which nothing weighs.
export const gdprPendsObjection: Law["pendsObjection"] = (category) =>
  (category.basis === "public-task" || category.basis === "legitimate-interests") &&
  !category.processedFor.includes("direct-marketing");

export const gdprKeeps: Law["keeps"] = (category) => {
  const exemptions = erasureExemptionsOf(category);
  return {
    obliged: category.basis === "legal-obligation",
    request: exemptions.length > 0,
    objection: gdprObjectable(category)
      ? exemptions.some((exemption) => SURVIVE_OBJECTION.includes(exemption))
      : exemptions.length > 0,
  };
};
