import type { Registry } from "@bounda-dev/core";
import { registry as invoicing } from "./invoicing-registry.ts";

// The invoicing app under three laws: the GDPR requires the tax ids kept, the FADP lets them be for
// a legal claim, and the LGPD gives nothing to keep them on.
export const registry = {
  ...invoicing,
  personalData: {
    laws: ["gdpr", "lgpd", "fadp"],
    automatedDecisions: {},
    categories: {
      invoices: {
        basis: { gdpr: "legal-obligation", otherwise: "contract" },
        erasureExemption: { fadp: "legal-claims" },
        retention: "6y",
        purposes: ["Serve the person"],
        holds: ["identifiers", "government-ids"],
        sources: ["data-subject"],
      },
    },
  },
} as unknown as Registry;
