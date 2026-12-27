import type { GdprWithholding } from "../../modules/gdpr.ts";
import {
  LGPD_ERASURE_EXEMPTIONS,
  LGPD_NORMS,
  LGPD_SENSITIVE_KINDS,
  type LgpdBasis,
  type LgpdCondition,
  type LgpdExportedErasureExemption,
  type LgpdExportedRight,
  type LgpdSensitiveData,
} from "../../modules/lgpd.ts";
import { heldAmong } from "./declaration.ts";
import {
  type CategoryUnder,
  type DecisionUnder,
  type ExportArgs,
  exemptionsKeeping,
  type Law,
  lawOf,
  type ToldUnder,
} from "./law.ts";
import { type LgpdReading, type LgpdValues, lgpdReadCategory } from "./lgpd-declaration.ts";
import { lgpdTransfers } from "./lgpd-transfer.ts";

type Category = CategoryUnder<LgpdValues>;
type Exemption = LgpdExportedErasureExemption["exemption"];

const CONDITION_ARTICLES: Readonly<Record<LgpdCondition, string>> = {
  "explicit-consent": "11(I)",
  "legal-obligation": "11(II)(a)",
  "public-policy": "11(II)(b)",
  "research-body": "11(II)(c)",
  "legal-claims": "11(II)(d)",
  "contract-rights": "11(II)(d)",
  "vital-interests": "11(II)(e)",
  "health-care": "11(II)(f)",
  "authentication-fraud-prevention": "11(II)(g)",
};

// Article 16 names what outlives the processing: an obligation and research. Claims and public
// policies rest on what allows the processing itself, which they do not end.
const KEPT_ON_BASIS: ReadonlyMap<LgpdBasis, LgpdExportedErasureExemption> = new Map([
  ["legal-obligation", { exemption: "legal-obligation", article: "16(I)" }],
  ["research-body", { exemption: "research-body", article: "16(II)" }],
  ["legal-claims", { exemption: "legal-claims", article: "7(VI)" }],
  ["public-policy", { exemption: "public-policy", article: "7(III)" }],
]);
const KEPT_ON_CONDITION: ReadonlyMap<LgpdCondition, LgpdExportedErasureExemption> = new Map([
  ["legal-obligation", { exemption: "legal-obligation", article: "16(I)" }],
  ["research-body", { exemption: "research-body", article: "16(II)" }],
  ["legal-claims", { exemption: "legal-claims", article: CONDITION_ARTICLES["legal-claims"] }],
  ["public-policy", { exemption: "public-policy", article: CONDITION_ARTICLES["public-policy"] }],
]);
const CLAIMED: LgpdExportedErasureExemption = { exemption: "research-body", article: "16(II)" };

const exemptionsOf = ({
  basis,
  special,
  erasureExemption,
}: Category): readonly LgpdExportedErasureExemption[] => {
  const own =
    special === null
      ? basis === null
        ? undefined
        : KEPT_ON_BASIS.get(basis)
      : KEPT_ON_CONDITION.get(special.condition);
  const kept: ReadonlyMap<Exemption, LgpdExportedErasureExemption> = new Map(
    [own, erasureExemption === null ? undefined : CLAIMED].flatMap((each) =>
      each === undefined ? [] : [[each.exemption, each]],
    ),
  );
  return [...kept.values()];
};

const sensitiveOf = ({ holds, special }: Category): LgpdSensitiveData | null => {
  const [first, ...rest] = heldAmong(holds, LGPD_SENSITIVE_KINDS);
  return first === undefined || special === null
    ? null
    : {
        kinds: [first, ...rest],
        condition: special.condition,
        article: CONDITION_ARTICLES[special.condition],
      };
};

// The law has no rule on what quotes someone else: the access it gives is to the person's own data.
const WITHHELD: readonly GdprWithholding[] = [{ reason: "rights-of-others", article: "18" }];

const onConsent = ({ basis, special }: Category): boolean =>
  basis === "consent" || special?.condition === "explicit-consent";

const onContract = ({ basis, special }: Category): boolean =>
  basis === "contract" || special?.condition === "contract-rights";

// The default category alone, which may be on anything: a right is told of it rather than left out.
const saysNothing = ({ basis, special }: Category): boolean => basis === null && special === null;

interface RightsFunction {
  (held: ExportArgs<ToldUnder<LgpdValues>, DecisionUnder<null>>): readonly LgpdExportedRight[];
}

const rights: RightsFunction = ({ categories: { all }, decisions }) => {
  const reaching = (
    right: LgpdExportedRight["right"],
    article: string,
    reaches: (category: Category) => boolean,
  ): readonly LgpdExportedRight[] => {
    const categories = all.filter(reaches).map(({ name }) => name);
    return categories.length === 0 ? [] : [{ right, article, categories }];
  };
  const decided = [...new Set(decisions.flatMap(({ categories }) => categories))];
  return [
    { right: "confirmation", article: "18(I)", categories: null },
    { right: "access", article: "18(II)", categories: null },
    { right: "rectification", article: "18(III)", categories: null },
    { right: "anonymisation-blocking-or-erasure", article: "18(IV)", categories: null },
    { right: "portability", article: "18(V)", categories: null },
    ...reaching("erasure", "18(VI)", (category) => onConsent(category) || saysNothing(category)),
    { right: "disclosure-information", article: "18(VII)", categories: null },
    ...reaching("withdraw-consent", "18(IX)", onConsent),
    ...reaching("objection", "18, §2", (category) => !onConsent(category)),
    ...reaching(
      "electronic-copy",
      "19, §3",
      (category) => onConsent(category) || onContract(category) || saysNothing(category),
    ),
    ...(decided.length === 0
      ? []
      : [{ right: "decision-review", article: "20", categories: decided } as const]),
    { right: "complaint", article: "18, §1", categories: null },
    { right: "complaint-to-consumer-body", article: "18, §8", categories: null },
  ];
};

export const lgpdReading: LgpdReading = {
  fields: ["basis", "special", "erasureExemption", "kind"],
  optional: [],
  ownName: [],
  specialKinds: LGPD_SENSITIVE_KINDS,
  conditionForBasis: true,
  undisclosedKinds: [],
  exportedAlone: false,
  norms: LGPD_NORMS,
  claims: LGPD_ERASURE_EXEMPTIONS,
  undeclared: { basis: null, special: null, erasureExemption: null },
  readCategory: lgpdReadCategory,
  takesGround: () => false,
  readDecision: () => null,
  keeps: (category) => {
    const exemptions = exemptionsOf(category);
    const kept = exemptions.length > 0;
    return {
      obliged: exemptions.some(({ exemption }) => exemption === "legal-obligation"),
      request: kept,
      objection: kept,
    };
  },
  // As `LgpdEnds` says it in the types.
  ends: ({ basis, special }) => {
    if (basis === "consent") return "it is on consent, which a withdrawal ends";
    return special?.condition === "explicit-consent"
      ? "its sensitive personal data rest on explicit-consent, which a withdrawal ends"
      : null;
  },
  // The objection of article 18, §2 is to a processing that breaks the law: nothing weighs it.
  weighed: [],
  objectable: () => false,
  pendsObjection: () => false,
  category: (category) => ({
    basis: category.basis,
    sensitive: sensitiveOf(category),
    erasureExemptions: exemptionsKeeping(category, exemptionsOf(category)),
  }),
  decision: () => ({ ground: null }),
  takesSafeguard: lgpdTransfers.takesSafeguard,
  recipient: lgpdTransfers.recipient,
  recipientCategory: (category) => ({
    basis: category?.basis ?? null,
    condition: category?.special?.condition ?? null,
  }),
  storeSafeguard: lgpdTransfers.storeSafeguard,
  placement: lgpdTransfers.placement,
  keepsUnderSafeguard: lgpdTransfers.keepsUnderSafeguard,
  store: (storage, store) => ({ transfer: lgpdTransfers.storeTransfer(storage, store) }),
  export: (held) => ({ rights: rights(held), withheld: WITHHELD }),
  record: { article: "37", withheld: WITHHELD },
  transferred: "Brazil (article 33)",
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

export const lgpd: Law<"lgpd"> = lawOf("lgpd", lgpdReading);
