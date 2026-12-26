import type { Registry } from "@bounda-dev/core";
import { registry as invoicing } from "./invoicing-registry.ts";

// The invoicing app when the GDPR alone keeps its tax ids, for legal claims.
export const registry = {
  ...invoicing,
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: "contract",
        special: { condition: "legal-claims" },
        retention: "6y",
        purposes: ["Serve the person"],
        holds: ["identifiers", "health"],
        sources: ["data-subject"],
      },
    },
  },
} as unknown as Registry;
