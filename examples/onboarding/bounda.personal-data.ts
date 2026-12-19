import type { PersonalData } from "./.bounda/types";

export const laws = ["gdpr"] satisfies PersonalData.Laws;

export const categories = {
  account: {
    basis: "contract",
    retention: "2y",
    purposes: ["Run the member's account and onboard them"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;

export const automatedDecisions = {} satisfies PersonalData.AutomatedDecisions;
