import type { ExportedRight, GdprSpecialCategories, GdprWithholding } from "../../modules/gdpr.ts";
import { GDPR_NORMS } from "../../modules/personal-data.ts";
import { SPECIAL_CATEGORY_KINDS } from "../../modules/personal-data-kind.ts";
import { DECLARED_EXEMPTIONS, specialKindsOf } from "./declaration.ts";
import { erasureOf, exemptionsTold } from "./erasure.ts";
import {
  type GdprReading,
  type GdprValues,
  gdprReadCategory,
  gdprReadDecision,
} from "./gdpr-declaration.ts";
import { gdprTransfers } from "./gdpr-transfer.ts";
import { type CategoryUnder, exemptionsKeeping, type Law, lawOf } from "./law.ts";
import { onConsent, rightsOf } from "./rights.ts";

// Those of what it holds that article 9(1) lists, with the condition it declares for them.
const specialOf = (category: CategoryUnder<GdprValues>): GdprSpecialCategories | null => {
  const kinds = specialKindsOf(category);
  return category.special === null || kinds === null
    ? null
    : { kinds, condition: category.special.condition };
};

const WITHHELD: readonly GdprWithholding[] = [{ reason: "rights-of-others", article: "15(4)" }];

const weighed = ["public-task", "legitimate-interests"];

const erasure = erasureOf(weighed);

const rights = rightsOf({
  weighed,
  withdrawable: onConsent,
  intervention: { article: "22(3)", in: ({ ground }) => ground !== "law" },
});

const COMPLAINT: ExportedRight = { right: "complaint", article: "77", categories: null };

// What the GDPR says, for the law of any name that says the same of what it is given: `gdpr`, and
// the laws Bounda's own tests bring beside it.
export const gdprReading: GdprReading = {
  fields: ["basis", "special", "criminal", "erasureExemption", "ground", "kind"],
  optional: [],
  ownName: [],
  specialKinds: SPECIAL_CATEGORY_KINDS,
  conditionForBasis: false,
  undisclosedKinds: [],
  exportedAlone: false,
  norms: GDPR_NORMS,
  claims: DECLARED_EXEMPTIONS,
  undeclared: { basis: null, special: null, criminal: null, erasureExemption: null },
  readCategory: gdprReadCategory,
  takesGround: () => true,
  readDecision: gdprReadDecision,
  keeps: erasure.keeps,
  ends: erasure.ends,
  weighed,
  objectable: erasure.objectable,
  pendsObjection: erasure.pendsObjection,
  category: (category) => ({
    basis: category.basis,
    special: specialOf(category),
    criminal: category.criminal,
    erasureExemptions: exemptionsKeeping(category, exemptionsTold(category)),
  }),
  decision: ({ ground }) => ({ ground }),
  takesSafeguard: gdprTransfers.takesSafeguard,
  recipient: gdprTransfers.recipient,
  recipientCategory: (category) => ({ basis: category?.basis ?? null }),
  storeSafeguard: gdprTransfers.storeSafeguard,
  placement: gdprTransfers.placement,
  keepsUnderSafeguard: gdprTransfers.keepsUnderSafeguard,
  store: (storage, store) => ({ transfer: gdprTransfers.storeTransfer(storage, store) }),
  export: (held) => ({ rights: [...rights(held), COMPLAINT], withheld: WITHHELD }),
  record: { article: "30", withheld: WITHHELD },
  transferred: "the European Economic Area (article 30(1)(e))",
  findings: [
    "unclassified",
    "looks-personal",
    "looks-undeclared",
    "unmarkable",
    "no-basis",
    "error-text",
    "no-location",
    "void-exemption",
  ],
};

export const gdpr: Law<"gdpr"> = lawOf("gdpr", gdprReading);
