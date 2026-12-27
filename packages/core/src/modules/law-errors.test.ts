import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const module = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

// A law Bounda does not admit, which only this project is under, beside the GDPR: it shares
// "consent" and "contract" with the GDPR's bases and has one of its own, has its own conditions
// and grounds, no notion of criminal data nor of an exemption a category claims, requires nothing
// kept, and has what is on consent end. It has a legal obligation, public health and a law among its
// own words too, which rest on a rule of its own as the GDPR's rest on one of the GDPR's.
const SECOND = `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {
    readonly second: {
      readonly basis: "consent" | "contract" | "agreement" | "legal-obligation";
      readonly special: {
        readonly condition: "explicit-consent" | "fraud-prevention" | "public-health";
      };
      readonly specialKinds: LawVocabularies["gdpr"]["specialKinds"];
      readonly undisclosedKinds: "bank-or-card-numbers" | "credentials";
      readonly ground: "contract" | "agreement" | "law";
      readonly norms: {
        readonly basis: "legal-obligation";
        readonly special: { readonly condition: "public-health" };
        readonly ground: "law";
      };
    };
  }
}
declare module "@bounda-dev/core" {
  interface LawReadings<Category> {
    readonly second: {
      readonly requires: false;
      readonly ends: Category extends { readonly basis: "consent" }
        ? "it is on consent, which a withdrawal ends"
        : never;
      readonly weighs: false;
      readonly keeps: false;
    };
  }
}
`;

const GENERATED = `
import type * as core from "@bounda-dev/core";
import type { PersonalDataLaws } from "@bounda-dev/core/law";
export declare namespace PersonalData {
  type Laws = PersonalDataLaws;
  type Categories = core.PersonalDataCategoriesOf<typeof import("./declared.ts")>;
  type AutomatedDecisions = core.AutomatedDecisionsOf<typeof import("./declared.ts")>;
}
`;

const SAID = 'retention: "1y", purposes: ["Serve them"], sources: ["data-subject"]';
const PLAIN = `${SAID}, holds: ["identifiers"]`;
const HEALTH = `basis: "contract", ${SAID}, holds: ["health"]`;
const RECORDS = `basis: "contract", ${SAID}, holds: ["criminal-records"]`;
const DECIDED =
  'categories: ["shared"], logic: "A score", significance: "Credit", consequences: "None", profiling: true';

// What `bounda.personal-data.ts` declares under the GDPR and the second law, by the case it stands
// for, each on a line of its own.
const DECLARED = {
  shared: `{ basis: "contract", ${PLAIN} }`,
  each: `{ basis: { gdpr: "legal-obligation", second: "agreement" }, ${PLAIN} }`,
  normEach: `{ basis: { gdpr: "legal-obligation", second: "legal-obligation" }, ${PLAIN} }`,
  rest: `{ basis: { gdpr: "legal-obligation", otherwise: "agreement" }, ${PLAIN} }`,
  restFirst: `{ basis: { second: "agreement", otherwise: "legitimate-interests" }, ${PLAIN} }`,
  conditioned: `{ ${HEALTH}, special: { condition: "explicit-consent" } }`,
  conditionedEach: `{ ${HEALTH}, special: { gdpr: { condition: "legal-claims" }, second: { condition: "fraud-prevention" } } }`,
  conditionedRest: `{ ${HEALTH}, special: { gdpr: { condition: "legal-claims" }, otherwise: { condition: "fraud-prevention" } } }`,
  authorisedNamed: `{ ${RECORDS}, criminal: { gdpr: { authority: "law" } } }`,
  exempt: `{ basis: "contract", ${PLAIN}, processedFor: ["statistics"], erasureExemption: { gdpr: "archiving-research-or-statistics" } }`,
  wordAlone: `{ basis: "legitimate-interests", ${PLAIN} }`,
  normAlone: `{ basis: "legal-obligation", ${PLAIN} }`,
  normOtherwise: `{ basis: { gdpr: "contract", otherwise: "legal-obligation" }, ${PLAIN} }`,
  normConditionAlone: `{ ${HEALTH}, special: { condition: "public-health" } }`,
  normConditionOtherwise: `{ ${HEALTH}, special: { gdpr: { condition: "legal-claims" }, otherwise: { condition: "public-health" } } }`,
  authorityAlone: `{ ${RECORDS}, criminal: { authority: "law" } }`,
  exemptAlone: `{ basis: "contract", ${PLAIN}, processedFor: ["statistics"], erasureExemption: "archiving-research-or-statistics" }`,
  unanswered: `{ basis: { gdpr: "legal-obligation" }, ${PLAIN} }`,
  notAdmitted: `{ basis: { gdpr: "agreement", second: "contract" }, ${PLAIN} }`,
  restNotAdmitted: `{ basis: { gdpr: "contract", otherwise: "legitimate-interests" }, ${PLAIN} }`,
  undeclaredLaw: `{ basis: { gdpr: "contract", second: "contract", third: "contract" }, ${PLAIN} }`,
  restForNone: `{ basis: { gdpr: "contract", second: "contract", otherwise: "contract" }, ${PLAIN} }`,
  restAlone: `{ basis: { otherwise: "contract" }, ${PLAIN} }`,
  conditionAlone: `{ ${HEALTH}, special: { condition: "legal-claims" } }`,
  conditionUnanswered: `{ ${HEALTH}, special: { gdpr: { condition: "legal-claims" } } }`,
  conditionBoth: `{ ${HEALTH}, special: { condition: "explicit-consent", gdpr: { condition: "legal-claims" }, second: { condition: "fraud-prevention" } } }`,
  authorisedWithout: `{ ${RECORDS}, criminal: { gdpr: { authority: "law" }, second: { authority: "law" } } }`,
  notALaw: `{ basis: { gdpr: "contract", contract: "contract" }, ${PLAIN} }`,
  conditionEachInside: `{ ${HEALTH}, special: { condition: { gdpr: "legal-claims", second: "fraud-prevention" } } }`,
  unsaid: `{ basis: { gdpr: "contract", second: undefined }, ${PLAIN} }`,
} as const;

const DECISIONS = {
  grounded: `{ ${DECIDED}, ground: "contract" }`,
  groundedEach: `{ ${DECIDED}, ground: { gdpr: "law", second: "agreement" } }`,
  groundAlone: `{ ${DECIDED}, ground: "explicit-consent" }`,
  normGroundAlone: `{ ${DECIDED}, ground: "law" }`,
  normGroundOtherwise: `{ ${DECIDED}, ground: { gdpr: "contract", otherwise: "law" } }`,
  groundUnanswered: `{ ${DECIDED}, ground: { gdpr: "law" } }`,
} as const;

const UNDER = 'readonly laws: ["gdpr", "second"]; readonly automatedDecisions: {}';
const ORDERS = `${SAID}; holds: ["identifiers"]`;

// What `.bounda/types.ts` checks of whole declarations, each on a line of its own.
const CHECKED = {
  agreed: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "legal-obligation"; second: "agreement" }; ${ORDERS} } } }`,
  noneGiven: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${ORDERS}; special: undefined } } }`,
  wordAlone: `{ ${UNDER}; readonly categories: { orders: { basis: "legitimate-interests"; ${ORDERS} } } }`,
  normAlone: `{ ${UNDER}; readonly categories: { orders: { basis: "legal-obligation"; ${ORDERS} } } }`,
  normOfOneLawAlone: `{ ${UNDER}; readonly categories: { orders: { basis: "public-task"; ${ORDERS} } } }`,
  normOtherwise: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "contract"; otherwise: "legal-obligation" }; ${ORDERS} } } }`,
  normOtherwiseAlone: `{ ${UNDER}; readonly categories: { orders: { basis: { otherwise: "legal-obligation" }; ${ORDERS} } } }`,
  normConditionAlone: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "public-health" } } } }`,
  normConditionOtherwise: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { gdpr: { condition: "legal-claims" }; otherwise: { condition: "public-health" } } } } }`,
  authorityAlone: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["criminal-records"]; criminal: { authority: "law" } } } }`,
  exemptionAlone: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${ORDERS}; erasureExemption: "public-health" } } }`,
  normGroundAlone: `{ readonly laws: ["gdpr", "second"]; readonly categories: { shared: { basis: "contract"; ${ORDERS} } }; readonly automatedDecisions: { scoring: { categories: ["shared"]; logic: "A score"; significance: "Credit"; consequences: "None"; profiling: true; ground: "law" } } }`,
  normEach: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "legal-obligation"; second: "legal-obligation" }; ${ORDERS} } } }`,
  unanswered: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "legal-obligation" }; ${ORDERS} } } }`,
  conditionAlone: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "legal-claims" } } } }`,
  contradicted: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "legal-obligation"; second: "consent" }; ${ORDERS} } } }`,
  groundAlone: `{ readonly laws: ["gdpr", "second"]; readonly categories: { shared: { basis: "contract"; ${ORDERS} } }; readonly automatedDecisions: { scoring: { categories: ["shared"]; logic: "A score"; significance: "Credit"; consequences: "None"; profiling: true; ground: "explicit-consent" } } }`,
  keptOnConsent: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "legal-obligation"; second: "agreement" }; ${SAID}; holds: ["health"]; special: { gdpr: { condition: "explicit-consent" }; second: { condition: "fraud-prevention" } } } } }`,
  restContradicted: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "legal-obligation"; otherwise: "consent" }; ${ORDERS} } } }`,
  misspelled: `{ ${UNDER}; readonly categories: { orders: { basis: "contrat"; ${ORDERS} } } }`,
  nothing: `{ ${UNDER}; readonly categories: { orders: { basis: null; ${ORDERS} } } }`,
  notALaw: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "contract"; contract: "contract" }; ${ORDERS} } } }`,
  conditionBoth: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "explicit-consent"; gdpr: { condition: "legal-claims" }; second: { condition: "fraud-prevention" } } } } }`,
  authorisedWithout: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["criminal-records"]; criminal: { gdpr: { authority: "law" }; second: { authority: "law" } } } } }`,
  unsaid: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "contract"; second: undefined }; ${ORDERS} } } }`,
  bothUnsaid: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: undefined; second: undefined }; ${ORDERS} } } }`,
  twoFields: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "contract" }; ${ORDERS}; erasureExemption: { gdpr: undefined } } } }`,
  twoContradicted: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "legal-obligation"; second: "consent" }; ${ORDERS} }; invoices: { basis: { gdpr: "legal-obligation"; otherwise: "consent" }; ${ORDERS} } } }`,
  restAlone: `{ ${UNDER}; readonly categories: { orders: { basis: { otherwise: "contract" }; ${ORDERS} } } }`,
  otherLawAlone: `{ ${UNDER}; readonly categories: { orders: { basis: { third: "contract" }; ${ORDERS} } } }`,
  otherLawCondition: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { third: { condition: "legal-claims" } } } } }`,
  conditionInside: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: { gdpr: "legal-claims"; second: "fraud-prevention" } } } } }`,
  conditionAndOtherLaw: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "explicit-consent"; third: { condition: "legal-claims" } } } } }`,
  namesNone: `{ ${UNDER}; readonly categories: { orders: { basis: {}; ${ORDERS} } } }`,
  restAuthority: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["criminal-records"]; criminal: { otherwise: { authority: "law" } } } } }`,
  restForNone: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "contract"; second: "contract"; otherwise: "contract" }; ${ORDERS} } } }`,
  restUnsaid: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "contract"; otherwise: undefined }; ${ORDERS} } } }`,
  notAdmitted: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "agreement"; second: "contract" }; ${ORDERS} } } }`,
  restNotAdmitted: `{ ${UNDER}; readonly categories: { orders: { basis: { gdpr: "contract"; otherwise: "legitimate-interests" }; ${ORDERS} } } }`,
  exemptionUnsaid: `{ ${UNDER}; readonly categories: { orders: { basis: "contract"; ${ORDERS}; erasureExemption: { gdpr: undefined } } } }`,
  mixed: `{ ${UNDER}; readonly categories: { cards: { basis: "contract"; ${SAID}; holds: ["identifiers", "bank-or-card-numbers"] } } }`,
  apart: `{ ${UNDER}; readonly categories: { contact: { basis: "contract"; ${ORDERS} }; cards: { basis: "contract"; ${SAID}; holds: ["bank-or-card-numbers", "credentials"] } } }`,
  mixedRetired: `{ ${UNDER}; readonly categories: { cards: { basis: "contract"; ${SAID}; holds: ["identifiers", "bank-or-card-numbers"]; retired: true } } }`,
} as const;

const UNDER_ONE = 'readonly laws: ["gdpr"]; readonly automatedDecisions: {}';

// The same of declarations under the GDPR alone, which takes each value alone.
const CHECKED_UNDER_ONE = {
  mixed: `{ ${UNDER_ONE}; readonly categories: { cards: { basis: "contract"; ${SAID}; holds: ["identifiers", "bank-or-card-numbers"] } } }`,
  alone: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${ORDERS} } } }`,
  named: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: { gdpr: "contract" }; ${ORDERS} } } }`,
  annotated: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "legal-claims"; evidence: { form: "F-12" } } } } }`,
  branded: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract" & { readonly brand: "basis" }; ${ORDERS} } } }`,
  annotatedByAny: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "legal-claims"; note: any } } } }`,
  annotatedByRecord: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "legal-claims"; note: Record<string, string> } } } }`,
  annotatedByCall: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "legal-claims"; reviewed: () => void } } } }`,
  namesNone: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: {}; ${ORDERS} } } }`,
  conditionAsBasis: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: { condition: "contract" }; ${ORDERS} } } }`,
  annotatedInList: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { condition: "legal-claims"; references: ["F-12"] } } } }`,
  rest: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: { otherwise: "contract" }; ${ORDERS} } } }`,
  conditioned: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { gdpr: { condition: "legal-claims" } } } } }`,
  exemptionUnsaid: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${ORDERS}; erasureExemption: { gdpr: undefined } } } }`,
  authorised: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["criminal-records"]; criminal: { gdpr: { authority: "law" } } } } }`,
  notALaw: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: { gdpr: "contract"; second: "contract" }; ${ORDERS} } } }`,
  otherLaw: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: { second: "contract" }; ${ORDERS} } } }`,
  otherLawCondition: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: "contract"; ${SAID}; holds: ["health"]; special: { second: { condition: "legal-claims" } } } } }`,
  twoFields: `{ ${UNDER_ONE}; readonly categories: { orders: { basis: { gdpr: "contract" }; ${ORDERS}; erasureExemption: { gdpr: "legal-claims" } } } }`,
  grounded: `{ readonly laws: ["gdpr"]; readonly categories: { shared: { basis: "contract"; ${ORDERS} } }; readonly automatedDecisions: { scoring: { categories: ["shared"]; logic: "A score"; significance: "Credit"; consequences: "None"; profiling: true; ground: { gdpr: "contract" } } } }`,
} as const;

// A declaration under both laws whose categories the GDPR weighs an objection to, or does not, by
// the basis each gives the GDPR: the second law weighs none.
const WEIGHED = `{ readonly laws: ["gdpr", "second"]; readonly categories: { named: { basis: { gdpr: "legitimate-interests"; second: "contract" }; ${ORDERS} }; rest: { basis: { second: "contract"; otherwise: "legitimate-interests" }; ${ORDERS} }; alone: { basis: "contract"; ${ORDERS} }; other: { basis: { gdpr: "contract"; second: "agreement" }; ${ORDERS} } } }`;

interface CompileError {
  // What the error underlines, to the end of its word.
  readonly at: string;
  // The deepest line of its message, which says what is wrong with what is declared.
  readonly says: string;
}

const FILES = {
  "second.ts": SECOND.trim().split("\n"),
  "generated.ts": GENERATED.trim().split("\n"),
  "declared.ts": [
    'import type { PersonalData } from "./generated.ts";',
    'export const laws = ["gdpr", "second"] satisfies PersonalData.Laws;',
    "export const categories = {",
    ...Object.entries(DECLARED).map(([name, category]) => `  ${name}: ${category},`),
    "} satisfies PersonalData.Categories;",
    "export const automatedDecisions = {",
    ...Object.entries(DECISIONS).map(([name, decision]) => `  ${name}: ${decision},`),
    "} satisfies PersonalData.AutomatedDecisions;",
  ],
  // A declaration that exports no laws, and the contracts and the check generated for it.
  "lawless.ts": [
    'import type { Lawless } from "./lawlesscheck.ts";',
    `export const categories = { orders: ${DECLARED.shared} } satisfies Lawless.Categories;`,
    "export const automatedDecisions = {} satisfies Lawless.AutomatedDecisions;",
  ],
  "lawlesscheck.ts": [
    'import type * as core from "@bounda-dev/core";',
    "type Expect<Check extends true> = Check;",
    "export declare namespace Lawless {",
    '  type Categories = core.PersonalDataCategoriesOf<typeof import("./lawless.ts")>;',
    '  type AutomatedDecisions = core.AutomatedDecisionsOf<typeof import("./lawless.ts")>;',
    "}",
    'export type lawless = Expect<core.DeclaresPersonalData<typeof import("./lawless.ts")>>;',
  ],
  "checked.ts": [
    'import type { DeclaresPersonalData } from "@bounda-dev/core";',
    "type Expect<Check extends true> = Check;",
    ...Object.entries(CHECKED).map(
      ([name, declaration]) =>
        `export type ${name} = Expect<DeclaresPersonalData<${declaration}>>;`,
    ),
  ],
  "weighed.ts": [
    'import type { ObjectionPendingCategoriesOf } from "@bounda-dev/core";',
    "type Expect<Check extends true> = Check;",
    "type Same<Names, Expected> = [Names] extends [Expected] ? ([Expected] extends [Names] ? true : false) : false;",
    `export type weighed = Expect<Same<ObjectionPendingCategoriesOf<${WEIGHED}>, "named" | "rest">>;`,
    `export type control = Expect<Same<ObjectionPendingCategoriesOf<${WEIGHED}>, "named">>;`,
  ],
  "checkedunderone.ts": [
    'import type { DeclaresPersonalData } from "@bounda-dev/core";',
    "type Expect<Check extends true> = Check;",
    ...Object.entries(CHECKED_UNDER_ONE).map(
      ([name, declaration]) =>
        `export type ${name} = Expect<DeclaresPersonalData<${declaration}>>;`,
    ),
  ],
} as const;

// The errors of each file, by the name its line declares.
const errors = new Map<string, Map<string, readonly CompileError[]>>();
let directory: string;

const compile = (project: string): Promise<string> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(REPO, "node_modules/typescript/bin/tsc"), "--pretty", "false", "-p", project],
      (_, stdout) => resolve(stdout),
    );
  });

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "bounda-law-errors-"));
  for (const [file, lines] of Object.entries(FILES)) {
    await writeFile(join(directory, file), lines.join("\n"));
  }
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      extends: join(REPO, "tsconfig.base.json"),
      compilerOptions: {
        isolatedDeclarations: false,
        declaration: false,
        paths: {
          "@bounda-dev/core": [module("personal-data.ts")],
          "@bounda-dev/core/law": [module("law.ts")],
        },
      },
      include: Object.keys(FILES),
    }),
  );
  const output = await compile(join(directory, "tsconfig.json"));
  // Each error starts with where it is, the lines that go deeper indented under it.
  for (const error of output.trim().split(/\r?\n(?! )/)) {
    const [first = "", ...deeper] = error.split(/\r?\n/);
    // Core's own sources, which the check brings with it, hold no statement of the second law.
    if (/^[^(]+\(\d+,\d+\): error/.test(first) && !first.includes(basename(directory))) {
      continue;
    }
    const [, file = first, row, column, message = first] =
      /([\w.]+)\((\d+),(\d+)\): error TS\d+: (.*)$/.exec(first) ?? [];
    const line = FILES[file as keyof typeof FILES]?.[Number(row) - 1] ?? "";
    const [, name = first] = /^(?:export type | {2})(\w+)/.exec(line) ?? [];
    const [at = ""] = /^"?[\w-]+"?/.exec(line.slice(Number(column) - 1)) ?? [];
    const says = (deeper.at(-1) ?? message).trim();
    const known = errors.get(file) ?? new Map<string, readonly CompileError[]>();
    errors.set(file, known.set(name, [...(known.get(name) ?? []), { at, says }]));
  }
});

afterAll(() => rm(directory, { recursive: true, force: true }));

const UNDER_BOTH = (field: string, every: string, of = "category") =>
  `'UnderSeveralLaws<["gdpr", "second"], "${field}", ${every}, "a ${of}'s ${field} is one of those, which every law admits and none of which rests on a rule or a contract of one law, or one per law: { gdpr: …, second: … } or { gdpr: …, otherwise: … }">'`;
// What the compiler says of a word inside `special` given alone, or of one per law given there.
const WHOLE =
  '\'AdmittedByEveryLaw<"explicit-consent", "a category\'s special alone takes the words every law admits, and none that rests on a rule or a contract of one law; to give one per law, give the whole of it under each: special: { gdpr: { … }, second: { … } } or { gdpr: { … }, otherwise: { … } }">\'';
const REST = (law: string, rest: string, field: string) =>
  `'AndOtherwise<"${law}", "${rest}", "${field}", "otherwise answers for the laws left out, and a law named is given a value, never undefined">'`;
const REST_WORDS = (words: string) =>
  `'AdmittedByEveryLaw<${words}, "otherwise takes the words every law it answers for admits, and none that rests on a rule or a contract of one law: that goes under the law's name">`;
const GDPR_ALONE = (field: string) =>
  `'EachLaw<"gdpr", "${field}", "a category's ${field} rests on a rule or a contract of one law: give one per law, { gdpr: … }">'`;
const EACH = (field: string) =>
  `'EachLaw<"gdpr" | "second", "${field}", "a key is a law the app is under, or otherwise for the laws not named">'`;

describe("what the compiler says, where it is declared, of a value under two laws", () => {
  it.each([
    [
      "a word one law alone has, given alone: the words both admit, and what to write",
      "wordAlone",
      "basis",
      `Type '"legitimate-interests"' is not assignable to type ${UNDER_BOTH("basis", '"consent" | "contract"')}.`,
    ],
    [
      "a word that rests on a rule of one law, given alone, though both admit it",
      "normAlone",
      "basis",
      `Type '"legal-obligation"' is not assignable to type ${UNDER_BOTH("basis", '"consent" | "contract"')}.`,
    ],
    [
      "a law left unanswered: the law, and otherwise",
      "unanswered",
      "basis",
      `Property 'second' is missing in type '{ gdpr: "legal-obligation"; }' but required in type ${EACH("basis")}.`,
    ],
    [
      "a word a law does not admit under its name",
      "notAdmitted",
      "gdpr",
      "Type '\"agreement\"' is not assignable to type 'LegalBasis | undefined'.",
    ],
    [
      "an otherwise a law it answers for does not admit",
      "restNotAdmitted",
      "basis",
      `Type '"legitimate-interests"' is not assignable to type ${REST_WORDS('"agreement" | "consent" | "contract"')} | undefined'.`,
    ],
    [
      "an otherwise that rests on a rule of one law, though the law it answers for admits it",
      "normOtherwise",
      "basis",
      `Type '"legal-obligation"' is not assignable to type ${REST_WORDS('"agreement" | "consent" | "contract"')} | undefined'.`,
    ],
    [
      "a condition that rests on a rule of one law, given alone",
      "normConditionAlone",
      "condition",
      `Type '"public-health"' is not assignable to type ${WHOLE}.`,
    ],
    [
      "such a condition under otherwise",
      "normConditionOtherwise",
      "special",
      `Type '"public-health"' is not assignable to type ${REST_WORDS('"explicit-consent" | "fraud-prevention"')}'.`,
    ],
    [
      "an authority given alone",
      "authorityAlone",
      "authority",
      `Object literal may only specify known properties, and 'authority' does not exist in type ${GDPR_ALONE("criminal")}.`,
    ],
    [
      "an exemption given alone",
      "exemptAlone",
      "erasureExemption",
      `Type '"archiving-research-or-statistics"' is not assignable to type 'UnderEachName<["gdpr"], "erasureExemption", "a category's erasureExemption rests on a rule or a contract of one law: give one per law, { gdpr: … }">'.`,
    ],
    [
      "a law the app is not under",
      "undeclaredLaw",
      "third",
      `Object literal may only specify known properties, and 'third' does not exist in type ${EACH("basis")}.`,
    ],
    [
      "an otherwise that answers for no law",
      "restForNone",
      "otherwise",
      `Object literal may only specify known properties, and 'otherwise' does not exist in type ${EACH("basis")}.`,
    ],
    [
      "an otherwise beside no law",
      "restAlone",
      "basis",
      `Property 'second' is missing in type '{ otherwise: "contract"; }' but required in type ${REST("second", "gdpr", "basis")}.`,
    ],
    [
      "a condition one law alone has, given alone",
      "conditionAlone",
      "condition",
      `Type '"legal-claims"' is not assignable to type ${WHOLE}.`,
    ],
    [
      "a condition per law inside special, which is given whole",
      "conditionEachInside",
      "condition",
      `Type '{ gdpr: string; second: string; }' is not assignable to type ${WHOLE}.`,
    ],
    [
      "a condition that leaves a law unanswered",
      "conditionUnanswered",
      "special",
      `Property 'second' is missing in type '{ gdpr: { condition: "legal-claims"; }; }' but required in type ${EACH("special")}.`,
    ],
    [
      "an authority under a law that has no such notion",
      "authorisedWithout",
      "second",
      `Object literal may only specify known properties, and 'second' does not exist in type ${GDPR_ALONE("criminal")}.`,
    ],
    [
      "a key that is no law the app is under, beside one that is",
      "notALaw",
      "contract",
      `Object literal may only specify known properties, and 'contract' does not exist in type ${REST("gdpr", "second", "basis").slice(0, -1)} | ${EACH("basis").slice(1)}.`,
    ],
    // The compiler takes it for an object that leaves `second` out, so it asks for `otherwise`:
    // what to do is in the name of the type it asks it by.
    [
      "undefined under a law's name",
      "unsaid",
      "basis",
      `Property 'otherwise' is missing in type '{ gdpr: "contract"; second: undefined; }' but required in type ${REST("gdpr", "second", "basis")}.`,
    ],
    [
      "a decision's ground one law alone has, given alone",
      "groundAlone",
      "ground",
      `Type '"explicit-consent"' is not assignable to type ${UNDER_BOTH("ground", '"contract"', "decision")}.`,
    ],
    [
      "a ground that rests on a rule of one law, under otherwise",
      "normGroundOtherwise",
      "ground",
      `Type '"law"' is not assignable to type ${REST_WORDS('"agreement" | "contract"')} | undefined'.`,
    ],
    [
      "such a ground given alone",
      "normGroundAlone",
      "ground",
      `Type '"law"' is not assignable to type ${UNDER_BOTH("ground", '"contract"', "decision")}.`,
    ],
    [
      "a decision's ground that leaves a law unanswered",
      "groundUnanswered",
      "ground",
      `Property 'second' is missing in type '{ gdpr: "law"; }' but required in type ${EACH("ground")}.`,
    ],
  ])("names %s", (_, declared, at, says) => {
    expect(errors.get("declared.ts")?.get(declared)).toEqual([{ at, says }]);
  });

  it("says nothing of a value both laws admit, of one per law, nor of otherwise for the rest", () => {
    expect([...(errors.get("declared.ts")?.keys() ?? [])].sort()).toEqual(
      [
        "wordAlone",
        "normAlone",
        "normOtherwise",
        "normConditionAlone",
        "normConditionOtherwise",
        "authorityAlone",
        "exemptAlone",
        "normGroundAlone",
        "normGroundOtherwise",
        "unanswered",
        "notAdmitted",
        "restNotAdmitted",
        "undeclaredLaw",
        "restForNone",
        "restAlone",
        "conditionAlone",
        "conditionUnanswered",
        "conditionEachInside",
        "authorisedWithout",
        "notALaw",
        "unsaid",
        "groundAlone",
        "groundUnanswered",
      ].sort(),
    );
    expect([...errors.keys()].sort()).toEqual([
      "checked.ts",
      "checkedunderone.ts",
      "declared.ts",
      "lawlesscheck.ts",
      "weighed.ts",
    ]);
  });

  // An object fits a union when each of its keys is one of some member's, so nothing there
  // refuses it: the generated check does, by the category's name, and the start.
  it("says nothing of a condition given alone beside one per law", () => {
    expect(errors.get("declared.ts")?.get("conditionBoth")).toBeUndefined();
  });
});

describe("what .bounda/types.ts says of a declaration under two laws, by the name of what declares it", () => {
  const refused = (message: string) =>
    `Type '${JSON.stringify(message)}' does not satisfy the constraint 'true'.`;

  it.each([
    [
      "a word one law alone has, given alone",
      "wordAlone",
      'bounda.personal-data.ts: category "orders" gives its basis "legitimate-interests" alone, which second does not admit: give one per law, { gdpr: …, second: … } or { gdpr: …, otherwise: … }',
    ],
    [
      "a word that rests on a rule of one law, given alone, though both admit it",
      "normAlone",
      'bounda.personal-data.ts: category "orders" gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }',
    ],
    [
      "one that the other law does not have",
      "normOfOneLawAlone",
      'bounda.personal-data.ts: category "orders" gives its basis "public-task" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }',
    ],
    [
      "such a word under otherwise",
      "normOtherwise",
      'bounda.personal-data.ts: category "orders" gives otherwise "legal-obligation" for its basis, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }',
    ],
    [
      "such a word under otherwise beside no law",
      "normOtherwiseAlone",
      'bounda.personal-data.ts: category "orders" gives otherwise "legal-obligation" for its basis, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }',
    ],
    [
      "a condition that rests on a rule of one law, given alone",
      "normConditionAlone",
      'bounda.personal-data.ts: category "orders" gives its special "public-health" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: { … }, second: { … } }',
    ],
    [
      "such a condition under otherwise",
      "normConditionOtherwise",
      'bounda.personal-data.ts: category "orders" gives otherwise "public-health" for its special, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: { … }, second: { … } }',
    ],
    [
      "an authority given alone, which one law has a notion of",
      "authorityAlone",
      'bounda.personal-data.ts: category "orders" gives its criminal "law" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: { … } }',
    ],
    [
      "an exemption given alone",
      "exemptionAlone",
      'bounda.personal-data.ts: category "orders" gives its erasureExemption "public-health" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: … }',
    ],
    [
      "a ground that rests on a rule of one law, given alone",
      "normGroundAlone",
      'bounda.personal-data.ts: automated decision "scoring" gives its ground "law" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }',
    ],
    [
      "a law left unanswered",
      "unanswered",
      'bounda.personal-data.ts: category "orders" gives its basis under gdpr and leaves second unanswered: add second, or otherwise for the laws not named',
    ],
    [
      "a condition one law alone has, given alone",
      "conditionAlone",
      'bounda.personal-data.ts: category "orders" gives its special alone, which second does not admit: give one per law, { gdpr: …, second: … } or { gdpr: …, otherwise: … }',
    ],
    [
      "a category one law requires kept while another has it end",
      "contradicted",
      'bounda.personal-data.ts: category "orders" must be kept under gdpr, while under second it is on consent, which a withdrawal ends: declare two categories',
    ],
    [
      "a decision's ground one law alone has, given alone",
      "groundAlone",
      'bounda.personal-data.ts: automated decision "scoring" gives its ground "explicit-consent" alone, which second does not admit: give one per law, { gdpr: …, second: … } or { gdpr: …, otherwise: … }',
    ],
    [
      "a category one law requires kept while otherwise has it end under another: a law reads its own name before otherwise",
      "restContradicted",
      'bounda.personal-data.ts: category "orders" must be kept under gdpr, while under second it is on consent, which a withdrawal ends: declare two categories',
    ],
    [
      "a word no law has, given alone: every law that does not admit it",
      "misspelled",
      'bounda.personal-data.ts: category "orders" gives its basis "contrat" alone, which gdpr and second do not admit: give one per law, { gdpr: …, second: … } or { gdpr: …, otherwise: … }',
    ],
    [
      "what is no word, given alone",
      "nothing",
      'bounda.personal-data.ts: category "orders" gives its basis alone, which gdpr and second do not admit: give one per law, { gdpr: …, second: … } or { gdpr: …, otherwise: … }',
    ],
    [
      "a key that is no law the app is under: the laws it is under",
      "notALaw",
      'bounda.personal-data.ts: category "orders" gives its basis for "contract", which is not a law the app is under: laws names "gdpr", "second"',
    ],
    [
      "a condition given alone beside one per law",
      "conditionBoth",
      'bounda.personal-data.ts: category "orders" gives its special both alone, by condition, and per law: give the whole of it under each law\'s name, { gdpr: { … }, second: { … } }',
    ],
    [
      "an authority under a law that has no such notion",
      "authorisedWithout",
      'bounda.personal-data.ts: category "orders" gives its criminal for second, which has no criminal of its own: leave second out',
    ],
    [
      "undefined under a law's name",
      "unsaid",
      'bounda.personal-data.ts: category "orders" gives its basis under second as undefined, which leaves second unanswered: give second a value',
    ],
    [
      "undefined under the name of the one law that has such a notion",
      "exemptionUnsaid",
      'bounda.personal-data.ts: category "orders" gives its erasureExemption under gdpr as undefined, which leaves gdpr unanswered: give gdpr a value',
    ],
    [
      "an otherwise beside no law",
      "restAlone",
      'bounda.personal-data.ts: category "orders" gives otherwise for its basis and names no law: give the value alone if every law admits it, or one per law, { gdpr: …, second: … }',
    ],
    [
      "an otherwise beside no law where one law has such a notion",
      "restAuthority",
      'bounda.personal-data.ts: category "orders" gives otherwise "law" for its criminal, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: { … } }',
    ],
    [
      "a law the app is not under, alone",
      "otherLawAlone",
      'bounda.personal-data.ts: category "orders" gives its basis for "third", which is not a law the app is under: laws names "gdpr", "second"',
    ],
    [
      "a condition for a law the app is not under, alone",
      "otherLawCondition",
      'bounda.personal-data.ts: category "orders" gives its special for "third", which is not a law the app is under: laws names "gdpr", "second"',
    ],
    [
      "a condition given alone beside one for a law the app is not under",
      "conditionAndOtherLaw",
      'bounda.personal-data.ts: category "orders" gives its special both alone, by condition, and per law: give the whole of it under each law\'s name, { gdpr: { … }, second: { … } }',
    ],
    [
      "one per law inside a condition, which is given alone",
      "conditionInside",
      'bounda.personal-data.ts: category "orders" gives its special alone, which gdpr and second do not admit: give one per law, { gdpr: …, second: … } or { gdpr: …, otherwise: … }',
    ],
    [
      "one that names no law",
      "namesNone",
      'bounda.personal-data.ts: category "orders" gives its basis per law and names no law: give one under gdpr and second',
    ],
    [
      "an otherwise that answers for no law",
      "restForNone",
      'bounda.personal-data.ts: category "orders" gives otherwise for its basis, while it names every law that has one: leave otherwise out',
    ],
    [
      "an otherwise that is undefined",
      "restUnsaid",
      'bounda.personal-data.ts: category "orders" gives otherwise for its basis as undefined, which leaves second unanswered: give otherwise a value',
    ],
    [
      "a word a law does not admit under its name",
      "notAdmitted",
      'bounda.personal-data.ts: category "orders" gives its basis "agreement" under gdpr, which gdpr does not admit',
    ],
    [
      "an otherwise a law it answers for does not admit",
      "restNotAdmitted",
      'bounda.personal-data.ts: category "orders" gives otherwise "legitimate-interests" for its basis, which second does not admit',
    ],
  ])("names %s", (_, checked, message) => {
    expect(errors.get("checked.ts")?.get(checked)).toEqual([
      { at: "DeclaresPersonalData", says: refused(message) },
    ]);
  });

  it("holds a law's own rule to the values under the law's name", () => {
    expect(errors.get("checked.ts")?.get("keptOnConsent")).toEqual([
      {
        at: "DeclaresPersonalData",
        says: refused(
          "bounda.personal-data.ts, under gdpr, declares a category that an exemption of article 17(3) keeps past a forgetting whose special data rests on explicit-consent, which a withdrawal ends",
        ),
      },
    ]);
  });

  // Several faults would be printed by the name of the type that holds them and the path of the
  // module, with one of them a line deeper: one is told, as the sentence it is.
  it.each([
    [
      "two laws left as undefined in one value",
      "bothUnsaid",
      /^category "orders" gives its basis under (gdpr|second) as undefined, which leaves \1 unanswered: give \1 a value$/,
    ],
    [
      "two values of one category",
      "twoFields",
      /^category "orders" gives its (basis under gdpr and leaves second unanswered: add second, or otherwise for the laws not named|erasureExemption under gdpr as undefined, which leaves gdpr unanswered: give gdpr a value)$/,
    ],
    [
      "two categories that cannot follow both laws",
      "twoContradicted",
      /^category "(orders|invoices)" must be kept under gdpr, while under second it is on consent, which a withdrawal ends: declare two categories$/,
    ],
  ])("tells one fault of %s, as a single fault reads", (_, checked, sentence) => {
    const [error, ...more] = errors.get("checked.ts")?.get(checked) ?? [];
    expect(more).toEqual([]);
    const [, told] =
      /^Type '("bounda\.personal-data\.ts: .*")' does not satisfy the constraint 'true'\.$/.exec(
        error?.says ?? "",
      ) ?? [];
    expect(JSON.parse(told ?? '""').replace("bounda.personal-data.ts: ", "")).toMatch(sentence);
  });

  it("leaves a value given as undefined to what refuses a category that gives it so", () => {
    expect(errors.get("checked.ts")?.get("noneGiven")).toEqual([
      {
        at: "DeclaresPersonalData",
        says: expect.stringMatching(
          /^Type '"bounda\.personal-data\.ts declares a category without/,
        ),
      },
    ]);
  });

  it("says nothing of one whose laws agree", () => {
    expect([...(errors.get("checked.ts")?.keys() ?? [])].sort()).toEqual(
      Object.keys(CHECKED)
        .filter((checked) => !["agreed", "normEach", "apart", "mixedRetired"].includes(checked))
        .sort(),
    );
  });
});

describe("what .bounda/types.ts says of a declaration under one law that gives a value per law", () => {
  const refused = (what: string, field: string) =>
    `Type '${JSON.stringify(`bounda.personal-data.ts: ${what} gives its ${field} per law, and the app is under one: give the value alone`)}' does not satisfy the constraint 'true'.`;

  it.each([
    ["a basis under the law's name", "named", 'category "orders"', "basis"],
    ["a basis under otherwise", "rest", 'category "orders"', "basis"],
    ["a condition under the law's name", "conditioned", 'category "orders"', "special"],
    ["an authority under the law's name", "authorised", 'category "orders"', "criminal"],
    [
      "an exemption that is undefined under it",
      "exemptionUnsaid",
      'category "orders"',
      "erasureExemption",
    ],
    [
      "a basis under it and under a law the app is not under",
      "notALaw",
      'category "orders"',
      "basis",
    ],
    ["a basis under a law the app is not under", "otherLaw", 'category "orders"', "basis"],
    ["a basis that names nothing", "namesNone", 'category "orders"', "basis"],
    ["a basis under another field's key", "conditionAsBasis", 'category "orders"', "basis"],
    [
      "a condition under a law the app is not under",
      "otherLawCondition",
      'category "orders"',
      "special",
    ],
    [
      "a decision's ground under the law's name",
      "grounded",
      'automated decision "scoring"',
      "ground",
    ],
  ])("names %s", (_, checked, what, field) => {
    expect(errors.get("checkedunderone.ts")?.get(checked)).toEqual([
      { at: "DeclaresPersonalData", says: refused(what, field) },
    ]);
  });

  it("tells one of two values given per law, as a single one reads", () => {
    expect([
      [{ at: "DeclaresPersonalData", says: refused('category "orders"', "basis") }],
      [{ at: "DeclaresPersonalData", says: refused('category "orders"', "erasureExemption") }],
    ]).toContainEqual(errors.get("checkedunderone.ts")?.get("twoFields"));
  });

  it("says nothing of a value given alone", () => {
    expect([...(errors.get("checkedunderone.ts")?.keys() ?? [])].sort()).toEqual(
      Object.keys(CHECKED_UNDER_ONE)
        .filter(
          (checked) =>
            ![
              "alone",
              "branded",
              "annotated",
              "annotatedByAny",
              "annotatedByRecord",
              "annotatedByCall",
              "annotatedInList",
              "mixed",
            ].includes(checked),
        )
        .sort(),
    );
  });
});

describe("the categories an objection is weighed for, under two laws", () => {
  it("are those some law weighs it for, each law reading the basis given to it", () => {
    expect([...(errors.get("weighed.ts")?.keys() ?? [])]).toEqual(["control"]);
  });
});

describe("what .bounda/types.ts says of a declaration that exports no laws", () => {
  it("is that it must export them, and nothing of the contracts it types the file by", () => {
    expect(errors.get("lawless.ts")).toBeUndefined();
    expect([...(errors.get("lawlesscheck.ts")?.keys() ?? [])]).toEqual(["lawless"]);
    expect(errors.get("lawlesscheck.ts")?.get("lawless")).toEqual([
      {
        at: "core",
        says: `Type '${JSON.stringify('bounda.personal-data.ts must export laws, the privacy laws the app is under, such as ["gdpr"]: Bounda admits gdpr, uk-gdpr, fadp, lgpd and ccpa')}' does not satisfy the constraint 'true'.`,
      },
    ]);
  });
});

describe("what the compiler says of a category that holds what a law never discloses", () => {
  it("refuses it beside anything else, naming the law, and takes it apart, retired or under laws that disclose it", () => {
    expect(
      errors
        .get("checked.ts")
        ?.get("mixed")
        ?.map(({ says }) => says),
    ).toEqual([
      `Type '"bounda.personal-data.ts: category \\"cards\\", under second, holds what second never discloses in an export beside other data: declare two categories"' does not satisfy the constraint 'true'.`,
    ]);
    expect(errors.get("checked.ts")?.has("apart")).toBe(false);
    expect(errors.get("checked.ts")?.has("mixedRetired")).toBe(false);
    expect(errors.get("checkedunderone.ts")?.has("mixed")).toBe(false);
  });
});
