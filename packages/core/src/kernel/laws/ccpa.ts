import { ConfigurationError } from "../../contracts/errors.ts";
import {
  CCPA_ERASURE_EXEMPTIONS,
  CCPA_NORMS,
  CCPA_RECIPIENT_KINDS,
  CCPA_UNADMITTED_KINDS,
  CCPA_UNDISCLOSED_KINDS,
  type CcpaDecisionSubject,
  type CcpaEnumeratedCategory,
  type CcpaExportedErasureExemption,
  type CcpaExportedRight,
  type CcpaSensitiveData,
  type CcpaSensitiveKind,
  type CcpaWithholding,
  NO_SALE,
} from "../../modules/ccpa.ts";
import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";
import {
  type CcpaReading,
  type CcpaValues,
  ccpaReadCategory,
  ccpaReadDecision,
  ccpaSensitiveIn,
} from "./ccpa-declaration.ts";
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

type Category = CategoryUnder<CcpaValues>;

interface Enumerated extends CcpaEnumeratedCategory {
  readonly kinds: readonly PersonalDataKind[];
}

// Section 1798.140(v)(1), in its order, with the kinds each takes in: (B) by what section 1798.80(e)
// lists, which it points to. Which kind falls where is Bounda's reading of the text. What it leaves
// out of every one is a kind the act does not enumerate.
const ENUMERATED: readonly Enumerated[] = [
  { letter: "A", name: "Identifiers", kinds: ["identifiers", "government-ids"] },
  {
    letter: "B",
    name: "Personal information described in subdivision (e) of Section 1798.80",
    kinds: [
      "identifiers",
      "government-ids",
      "bank-or-card-numbers",
      "finances",
      "health",
      "health-ids",
      "employment",
      "education",
    ],
  },
  {
    letter: "C",
    name: "Characteristics of protected classifications under California or federal law",
    kinds: [
      "demographics",
      "ethnicity",
      "beliefs",
      "citizenship-or-immigration",
      "health",
      "genetic",
      "sexuality",
    ],
  },
  { letter: "D", name: "Commercial information", kinds: ["purchases"] },
  { letter: "E", name: "Biometric information", kinds: ["biometric"] },
  {
    letter: "F",
    name: "Internet or other electronic network activity information",
    kinds: ["online-activity"],
  },
  { letter: "G", name: "Geolocation data", kinds: ["location", "approximate-location"] },
  {
    letter: "H",
    name: "Audio, electronic, visual, thermal, olfactory, or similar information",
    kinds: ["photos-or-recordings"],
  },
  { letter: "I", name: "Professional or employment-related information", kinds: ["employment"] },
  { letter: "J", name: "Education information", kinds: ["education"] },
  {
    letter: "K",
    name: "Inferences drawn from any of the information identified in this subdivision to create a profile about a consumer",
    kinds: ["inferences"],
  },
];

const POINTS: Readonly<Record<CcpaSensitiveKind, string>> = {
  "government-ids": "(1)(A)",
  credentials: "(1)(B)",
  "bank-or-card-numbers": "(1)(B)",
  location: "(1)(C)",
  ethnicity: "(1)(D)",
  "citizenship-or-immigration": "(1)(D)",
  beliefs: "(1)(D)",
  "union-membership": "(1)(D)",
  "private-messages": "(1)(E)",
  genetic: "(1)(F)",
  neural: "(1)(G)",
  biometric: "(2)(A)",
  health: "(2)(B)",
  "health-ids": "(2)(B)",
  sexuality: "(2)(C)",
};

const enumeratedOf = ({ holds }: Category): readonly CcpaEnumeratedCategory[] =>
  ENUMERATED.filter(({ kinds }) => heldAmong(holds, kinds).length > 0).map(({ letter, name }) => ({
    letter,
    name,
  }));

const sensitiveOf = ({ holds }: Category): CcpaSensitiveData | null => {
  const [first, ...rest] = ccpaSensitiveIn(holds);
  if (first === undefined) return null;
  const others = rest.map((kind) => POINTS[kind]).filter((point) => point !== POINTS[first]);
  return { kinds: [first, ...rest], points: [POINTS[first], ...new Set(others)] };
};

const EXEMPTION_SECTIONS: Readonly<Record<CcpaExportedErasureExemption["exemption"], string>> = {
  "legal-obligation": "1798.105(d)(8)",
  "legal-claims": "1798.145(a)(1)(E)",
  "consented-research": "1798.105(d)(6)",
};

const exemptionsOf = ({
  basis,
  erasureExemption,
}: Category): readonly CcpaExportedErasureExemption[] =>
  [basis, erasureExemption].flatMap((exemption) =>
    exemption === null ? [] : [{ exemption, article: EXEMPTION_SECTIONS[exemption] }],
  );

const WITHHELD: readonly CcpaWithholding[] = [
  { reason: "rights-of-others", article: "1798.145(k)" },
  { reason: "never-disclosed", article: "11 CCR 7024(d)" },
];

interface RightsFunction {
  (
    held: ExportArgs<ToldUnder<CcpaValues>, DecisionUnder<CcpaDecisionSubject>>,
  ): readonly CcpaExportedRight[];
}

const rights: RightsFunction = ({ categories: { all }, decisions }) => {
  const significant = [
    ...new Set(
      decisions
        .filter(({ ground: about }) => about !== "other")
        .flatMap(({ categories }) => categories),
    ),
  ];
  const deletable = all
    .filter((category) => exemptionsKeeping(category, exemptionsOf(category)).length === 0)
    .map(({ name }) => name);
  return [
    { right: "know", article: "1798.110", categories: null },
    { right: "know", article: "1798.115", categories: null },
    { right: "deletion", article: "1798.105", categories: deletable },
    { right: "correction", article: "1798.106", categories: null },
    { right: "portable-copy", article: "1798.130(a)(3)(B)(iii)", categories: null },
    { right: "no-retaliation", article: "1798.125", categories: null },
    ...(significant.length === 0
      ? []
      : ([
          { right: "decision-access", article: "11 CCR 7222", categories: significant },
          { right: "decision-opt-out", article: "11 CCR 7221", categories: significant },
        ] as const)),
    { right: "complaint", article: "11 CCR 7300", categories: null },
  ];
};

const refuseSafeguard: CcpaReading["storeSafeguard"] = ({ path, safeguard }) => {
  if (safeguard === undefined) return;
  throw new ConfigurationError(
    `${path} declares a safeguard, and ccpa has no rule on keeping data in another country: remove its safeguard`,
  );
};

export const ccpaReading: CcpaReading = {
  fields: ["basis", "erasureExemption", "about", "kind"],
  optional: ["basis"],
  ownName: ["basis", "kind"],
  specialKinds: [],
  conditionForBasis: false,
  undisclosedKinds: CCPA_UNDISCLOSED_KINDS,
  exportedAlone: true,
  norms: CCPA_NORMS,
  claims: CCPA_ERASURE_EXEMPTIONS,
  undeclared: { basis: null, erasureExemption: null },
  readCategory: ccpaReadCategory,
  takesGround: () => false,
  readDecision: ccpaReadDecision,
  keeps: (category) => {
    const kept = exemptionsOf(category).length > 0;
    return { obliged: category.basis === "legal-obligation", request: kept, objection: kept };
  },
  // Withdrawing a consent and objecting are no notions of the act: another law of the app says them.
  ends: () => null,
  weighed: [],
  objectable: () => false,
  pendsObjection: () => false,
  category: (category) => ({
    basis: category.basis,
    enumerated: enumeratedOf(category),
    sensitive: sensitiveOf(category),
    erasureExemptions: exemptionsKeeping(category, exemptionsOf(category)),
  }),
  decision: ({ ground: about }) => ({ about }),
  takesSafeguard: () => false,
  recipient: ({ kind, safeguard, fail }) => {
    if (CCPA_UNADMITTED_KINDS.some((word) => word === kind)) {
      return fail(`recipient.kind is ${JSON.stringify(kind)}, and ${NO_SALE}`);
    }
    const known = CCPA_RECIPIENT_KINDS.find((word) => word === kind);
    if (known === undefined) {
      return fail(
        `recipient.kind ${JSON.stringify(kind)} is none of ${CCPA_RECIPIENT_KINDS.map((word) => JSON.stringify(word)).join(", ")}`,
      );
    }
    if (safeguard !== undefined) {
      return fail(
        "ccpa has no rule on sending data to another country, so recipient takes no safeguard: remove it",
      );
    }
    return { kind: known, transfer: null };
  },
  recipientCategory: (category) => ({ basis: category?.basis ?? null }),
  storeSafeguard: refuseSafeguard,
  placement: refuseSafeguard,
  keepsUnderSafeguard: () => false,
  store: () => ({ transfer: null }),
  export: (held) => ({ rights: rights(held), withheld: WITHHELD }),
  record: { article: "1798.130(a)(5)", withheld: WITHHELD },
  transferred: null,
  findings: [
    "unclassified",
    "looks-personal",
    "looks-undeclared",
    "unmarkable",
    "no-basis",
    "error-text",
    "void-exemption",
  ],
};

export const ccpa: Law<"ccpa"> = lawOf("ccpa", ccpaReading);
