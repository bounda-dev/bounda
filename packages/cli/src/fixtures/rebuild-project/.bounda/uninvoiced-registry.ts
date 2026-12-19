import type { Registry } from "@bounda-dev/core";
import { registry as invoicing } from "./invoicing-registry.ts";

// The invoicing app once its tax ids are kept for less and by no law.
export const registry = {
  ...invoicing,
  personalData: {
    laws: ["gdpr"],
    automatedDecisions: {},
    categories: {
      invoices: { basis: "contract", retention: "30d", purposes: ["Serve the person"], holds: ["identifiers"], sources: ["data-subject"] },
    },
  },
} as unknown as Registry;
