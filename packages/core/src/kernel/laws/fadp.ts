import {
  FADP_ERASURE_EXEMPTIONS,
  FADP_NORMS,
  FADP_SENSITIVE_KINDS,
  type FadpAutomatedDecisionGround,
  type FadpExportedErasureExemption,
  type FadpExportedRight,
  type FadpSensitiveData,
} from "../../modules/fadp.ts";
import type { GdprWithholding } from "../../modules/gdpr.ts";
import { heldAmong } from "./declaration.ts";
import {
  type FadpReading,
  type FadpValues,
  fadpReadCategory,
  fadpReadDecision,
} from "./fadp-declaration.ts";
import { fadpTransfers } from "./fadp-transfer.ts";
import {
  type CategoryUnder,
  type DecisionUnder,
  type ExportArgs,
  exemptionsKeeping,
  type Law,
  lawOf,
  type ToldUnder,
} from "./law.ts";

type Category = CategoryUnder<FadpValues>;

const EXEMPTION_ARTICLES: Readonly<Record<FadpExportedErasureExemption["exemption"], string>> = {
  "legal-obligation": "31(1)",
  "legal-claims": "31(1)",
  "public-interest": "31(1)",
  "archiving-research-or-statistics": "31(2)(e)",
};

const sensitiveOf = ({ holds }: Category): FadpSensitiveData | null => {
  const [first, ...rest] = heldAmong(holds, FADP_SENSITIVE_KINDS);
  return first === undefined ? null : { kinds: [first, ...rest] };
};

const exemptionsOf = ({
  basis,
  erasureExemption,
}: Category): readonly FadpExportedErasureExemption[] =>
  [basis === "legal-obligation" ? basis : null, erasureExemption].flatMap((exemption) =>
    exemption === null ? [] : [{ exemption, article: EXEMPTION_ARTICLES[exemption] }],
  );

const WITHHELD: readonly GdprWithholding[] = [{ reason: "rights-of-others", article: "26(1)(b)" }];

interface RightsFunction {
  (
    held: ExportArgs<ToldUnder<FadpValues>, DecisionUnder<FadpAutomatedDecisionGround | null>>,
  ): readonly FadpExportedRight[];
}

const optional = (right: FadpExportedRight & { readonly categories: readonly string[] }) =>
  right.categories.length === 0 ? [] : [right];

// Processed with the person's consent, or in connection with a contract (article 28(1)(b)); one that
// declares no basis may be either.
const isPortable = ({ basis }: Category): boolean =>
  basis === null || basis === "consent" || basis === "contract";

const rights: RightsFunction = ({ categories: { all }, decisions }) => [
  { right: "access", article: "25", categories: null },
  ...optional({
    right: "portability",
    article: "28",
    categories: all.filter(isPortable).map(({ name }) => name),
  }),
  { right: "rectification", article: "32(1)", categories: null },
  { right: "note-of-dispute", article: "32(3)", categories: null },
  {
    right: "erasure",
    article: "32(2)(c)",
    categories: all
      .filter((category) => exemptionsKeeping(category, exemptionsOf(category)).length === 0)
      .map(({ name }) => name),
  },
  { right: "prohibition-of-processing", article: "32(2)(a)", categories: null },
  { right: "prohibition-of-disclosure", article: "32(2)(b)", categories: null },
  // An explicit consent to the decision being automated leaves none (article 21(3)(b)). A contract
  // does only where the person was granted what they asked for, which no declaration says.
  ...optional({
    right: "human-intervention",
    article: "21(2)",
    categories: [
      ...new Set(
        decisions
          .filter(({ ground }) => ground !== "explicit-consent")
          .flatMap(({ categories }) => categories),
      ),
    ],
  }),
  { right: "complaint", article: "49", categories: null },
];

export const fadpReading: FadpReading = {
  fields: ["basis", "erasureExemption", "ground", "kind"],
  optional: ["basis", "ground"],
  ownName: [],
  specialKinds: [],
  conditionForBasis: false,
  undisclosedKinds: [],
  exportedAlone: false,
  norms: FADP_NORMS,
  claims: FADP_ERASURE_EXEMPTIONS,
  undeclared: { basis: null, erasureExemption: null },
  readCategory: fadpReadCategory,
  takesGround: () => true,
  readDecision: fadpReadDecision,
  keeps: (category) => {
    const kept = exemptionsOf(category).length > 0;
    return { obliged: category.basis === "legal-obligation", request: kept, objection: kept };
  },
  ends: ({ basis }) => (basis === "consent" ? "it is on consent, which a withdrawal ends" : null),
  weighed: [],
  objectable: () => false,
  pendsObjection: () => false,
  category: (category) => ({
    basis: category.basis,
    sensitive: sensitiveOf(category),
    erasureExemptions: exemptionsKeeping(category, exemptionsOf(category)),
  }),
  decision: ({ ground }) => ({ ground }),
  takesSafeguard: fadpTransfers.takesSafeguard,
  recipient: fadpTransfers.recipient,
  recipientCategory: (category) => ({ basis: category?.basis ?? null }),
  storeSafeguard: fadpTransfers.storeSafeguard,
  placement: fadpTransfers.placement,
  keepsUnderSafeguard: fadpTransfers.keepsUnderSafeguard,
  store: (storage, store) => ({ transfer: fadpTransfers.storeTransfer(storage, store) }),
  export: (held) => ({ rights: rights(held), withheld: WITHHELD }),
  record: { article: "12", withheld: WITHHELD },
  transferred: "Switzerland (article 12(2)(g))",
  // `no-basis` too, though the act asks for none: such a field has no purpose either, which the
  // record needs (article 12(2)(b)).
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

export const fadp: Law<"fadp"> = lawOf("fadp", fadpReading);
