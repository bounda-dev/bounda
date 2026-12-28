import type { PersonalData } from "./.bounda/types";

export const laws = ["gdpr"] satisfies PersonalData.Laws;

export const categories = {
  delivery: {
    basis: "contract",
    retention: "6y",
    purposes: ["Deliver the order"],
    holds: ["identifiers"],
    sources: ["data-subject"],
  },
} satisfies PersonalData.Categories;

export const automatedDecisions = {} satisfies PersonalData.AutomatedDecisions;
