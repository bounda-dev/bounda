import type { Registry } from "@bounda-dev/core";
import { registry as invoicing } from "./invoicing-registry.ts";

// The app of the claims registry under the FADP too, which claims nothing of what the GDPR keeps.
export const registry = {
  ...invoicing,
  personalData: {
    laws: ["gdpr", "fadp"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "contract",
        special: { gdpr: { condition: "legal-claims" } },
        retention: "6y",
        purposes: ["Serve the person"],
        holds: ["identifiers", "health"],
        sources: ["data-subject"],
      },
    },
  },
} as unknown as Registry;
