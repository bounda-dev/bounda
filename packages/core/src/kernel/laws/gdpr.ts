import type { ErasureExemption } from "../../modules/personal-data.ts";
import { gdprRights } from "./gdpr-rights.ts";
import { recipientTransferOf, storeTransfer } from "./gdpr-transfer.ts";
import type { Law } from "./law.ts";

const EXEMPTION_ARTICLES: Readonly<Record<ErasureExemption, string>> = {
  "legal-obligation": "17(3)(b)",
  "public-task": "17(3)(b)",
  "public-health": "17(3)(c)",
  "archiving-research-or-statistics": "17(3)(d)",
  "legal-claims": "17(3)(e)",
};

export const gdpr: Law = {
  name: "gdpr",
  category: ({ basis, special, criminal, exemptions }) => ({
    basis,
    special,
    criminal,
    erasureExemptions: exemptions.map((exemption) => ({
      exemption,
      article: EXEMPTION_ARTICLES[exemption],
    })),
  }),
  decision: ({ ground }) => ({ ground }),
  recipient: ({ kind, country, safeguard }) => ({
    kind,
    transfer: recipientTransferOf(country, safeguard),
  }),
  recipientCategory: (category) => ({ basis: category?.basis ?? null }),
  store: (storage, store) => ({ transfer: storeTransfer(storage, store) }),
  rights: gdprRights,
  withheld: [{ reason: "rights-of-others", article: "15(4)" }],
  record: "30",
  findings: [
    "unclassified",
    "looks-personal",
    "looks-special",
    "unmarkable",
    "no-basis",
    "error-text",
    "no-location",
  ],
};
