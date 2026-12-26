import type { GdprSpecialCategories, GdprWithholding } from "../../modules/gdpr.ts";
import { type ErasureExemption, GDPR_NORMS } from "../../modules/personal-data.ts";
import {
  SPECIAL_CATEGORY_KINDS,
  type SpecialCategoryKind,
} from "../../modules/personal-data-kind.ts";
import {
  erasureExemptionsOf,
  type GdprReading,
  type GdprValues,
  gdprReadCategory,
  gdprReadDecision,
} from "./gdpr-declaration.ts";
import { gdprEnds, gdprKeeps, gdprObjectable, gdprPendsObjection } from "./gdpr-erasure.ts";
import { gdprKeepsUnderSafeguard, gdprPlacement, gdprStoreSafeguard } from "./gdpr-placement.ts";
import { gdprRights } from "./gdpr-rights.ts";
import { gdprRecipient, gdprTakesSafeguard, storeTransfer } from "./gdpr-transfer.ts";
import { type CategoryUnder, type Law, lawOf } from "./law.ts";

const EXEMPTION_ARTICLES: Readonly<Record<ErasureExemption, string>> = {
  "legal-obligation": "17(3)(b)",
  "public-task": "17(3)(b)",
  "public-health": "17(3)(c)",
  "archiving-research-or-statistics": "17(3)(d)",
  "legal-claims": "17(3)(e)",
};

// Those of what it holds that article 9(1) lists, with the condition it declares for them.
const specialOf = ({ holds, special }: CategoryUnder<GdprValues>): GdprSpecialCategories | null => {
  const [first, ...rest] = (holds ?? []).filter((kind): kind is SpecialCategoryKind =>
    SPECIAL_CATEGORY_KINDS.includes(kind as SpecialCategoryKind),
  );
  return special === null || first === undefined
    ? null
    : { kinds: [first, ...rest], condition: special.condition };
};

const WITHHELD: readonly GdprWithholding[] = [{ reason: "rights-of-others", article: "15(4)" }];

// What the GDPR says, for the law of any name that says the same of what it is given: `gdpr`, and
// the laws Bounda's own tests bring beside it.
export const gdprReading: GdprReading = {
  fields: ["basis", "special", "criminal", "erasureExemption", "ground", "kind"],
  norms: GDPR_NORMS,
  undeclared: { basis: null, special: null, criminal: null, erasureExemption: null },
  readCategory: gdprReadCategory,
  readDecision: gdprReadDecision,
  keeps: gdprKeeps,
  ends: gdprEnds,
  objectable: gdprObjectable,
  pendsObjection: gdprPendsObjection,
  category: (category) => ({
    basis: category.basis,
    special: specialOf(category),
    criminal: category.criminal,
    erasureExemptions: erasureExemptionsOf(category).map((exemption) => ({
      exemption,
      article: EXEMPTION_ARTICLES[exemption],
    })),
  }),
  decision: ({ ground }) => ({ ground }),
  takesSafeguard: gdprTakesSafeguard,
  recipient: gdprRecipient,
  recipientCategory: (category) => ({ basis: category?.basis ?? null }),
  storeSafeguard: gdprStoreSafeguard,
  placement: gdprPlacement,
  keepsUnderSafeguard: gdprKeepsUnderSafeguard,
  store: (storage, store) => ({ transfer: storeTransfer(storage, store) }),
  export: (held) => ({ rights: gdprRights(held), withheld: WITHHELD }),
  record: { article: "30", withheld: WITHHELD },
  findings: [
    "unclassified",
    "looks-personal",
    "looks-undeclared",
    "unmarkable",
    "no-basis",
    "error-text",
    "no-location",
  ],
};

export const gdpr: Law<"gdpr"> = lawOf("gdpr", gdprReading);
