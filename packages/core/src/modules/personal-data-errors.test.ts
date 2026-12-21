import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const module = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");
const SAID = 'retention: "1y", purposes: ["Serve them"], sources: ["data-subject"]';
const CONTRACT = `basis: "contract", ${SAID}`;
const ON_CONSENT = 'special: { condition: "explicit-consent" }';
const BY_LAW = 'criminal: { authority: "law" }';

// What each category of `bounda.personal-data.ts` declares, by the case it stands for.
const CATEGORIES = {
  unheld: `{ ${CONTRACT} }`,
  misspelled: `{ ${CONTRACT}, holds: ["identifiers", "helth"] }`,
  unconditioned: `{ ${CONTRACT}, holds: ["identifiers", "health"] }`,
  whim: `{ ${CONTRACT}, holds: ["health"], special: { condition: "whim" } }`,
  unauthorised: `{ ${CONTRACT}, holds: ["criminal-records", "identifiers"] }`,
  court: `{ ${CONTRACT}, holds: ["criminal-records"], criminal: { authority: "court" } }`,
  neither: `{ ${CONTRACT}, holds: ["health", "criminal-records"] }`,
  conditionAlone: `{ ${CONTRACT}, holds: ["health", "criminal-records"], ${ON_CONSENT} }`,
  authorityAlone: `{ ${CONTRACT}, holds: ["health", "criminal-records"], ${BY_LAW} }`,
  unbased: `{ ${SAID}, holds: ["identifiers"] }`,
  baseless: `{ basis: "whim", ${SAID}, holds: ["health"], ${ON_CONSENT} }`,
  unbounded: `{ basis: "contract", purposes: ["Serve them"], sources: ["data-subject"], holds: ["criminal-records"], ${BY_LAW} }`,
  overspelled: `{ ${CONTRACT}, holds: ["identifiers"], retird: true }`,
  accepted: `{ ${CONTRACT}, holds: ["criminal-records", "health"], ${ON_CONSENT}, ${BY_LAW} }`,
} as const;

const DECIDED =
  'categories: ["default"], logic: "A score", significance: "Credit", consequences: "None", profiling: true';

// What the compiler said of a category and of a decision before a declaration was typed by its
// laws, word for word: under one law it says the same.
const FAULTY_CATEGORIES = {
  unheld: {
    declares: `{ ${CONTRACT} }`,
    at: "unheld",
    says: "Property 'holds' is missing in type '{ basis: \"contract\"; retention: \"1y\"; purposes: [string]; sources: [\"data-subject\"]; }' but required in type 'HoldsNoSpecial'.",
  },
  misspelled: {
    declares: `{ ${CONTRACT}, holds: ["identifiers", "helth"] }`,
    at: '"helth"',
    says: "Type '\"helth\"' is not assignable to type 'PersonalDataKind'. Did you mean '\"health\"'?",
  },
  unconditioned: {
    declares: `{ ${CONTRACT}, holds: ["identifiers", "health"] }`,
    at: "unconditioned",
    says: 'Property \'special\' is missing in type \'{ basis: "contract"; retention: "1y"; purposes: [string]; sources: ["data-subject"]; holds: ("health" | "identifiers")[]; }\' but required in type \'WithSpecial\'.',
  },
  whim: {
    declares: `{ ${CONTRACT}, holds: ["health"], special: { condition: "whim" } }`,
    at: "condition",
    says: "Type '\"whim\"' is not assignable to type 'SpecialCategoryCondition'.",
  },
  unauthorised: {
    declares: `{ ${CONTRACT}, holds: ["criminal-records", "identifiers"] }`,
    at: "unauthorised",
    says: 'Property \'criminal\' is missing in type \'{ basis: "contract"; retention: "1y"; purposes: [string]; sources: ["data-subject"]; holds: ("criminal-records" | "identifiers")[]; }\' but required in type \'WithCriminal\'.',
  },
  court: {
    declares: `{ ${CONTRACT}, holds: ["criminal-records"], criminal: { authority: "court" } }`,
    at: "authority",
    says: "Type '\"court\"' is not assignable to type 'CriminalDataAuthority'.",
  },
  neither: {
    declares: `{ ${CONTRACT}, holds: ["health", "criminal-records"] }`,
    at: "neither",
    says: 'Type \'{ basis: "contract"; retention: "1y"; purposes: [string]; sources: ["data-subject"]; holds: ("criminal-records" | "health")[]; }\' is missing the following properties from type \'WithSpecialAndCriminal\': special, criminal',
  },
  conditionAlone: {
    declares: `{ ${CONTRACT}, holds: ["health", "criminal-records"], ${ON_CONSENT} }`,
    at: "conditionAlone",
    says: 'Property \'criminal\' is missing in type \'{ basis: "contract"; retention: "1y"; purposes: [string]; sources: ["data-subject"]; holds: ("criminal-records" | "health")[]; special: { condition: "explicit-consent"; }; }\' but required in type \'WithSpecialAndCriminal\'.',
  },
  authorityAlone: {
    declares: `{ ${CONTRACT}, holds: ["health", "criminal-records"], ${BY_LAW} }`,
    at: "authorityAlone",
    says: 'Property \'special\' is missing in type \'{ basis: "contract"; retention: "1y"; purposes: [string]; sources: ["data-subject"]; holds: ("criminal-records" | "health")[]; criminal: { authority: "law"; }; }\' but required in type \'WithSpecialAndCriminal\'.',
  },
  unbased: {
    declares: `{ ${SAID}, holds: ["identifiers"] }`,
    at: "unbased",
    says: "Property 'basis' is missing in type '{ retention: \"1y\"; purposes: [string]; sources: [\"data-subject\"]; holds: \"identifiers\"[]; }' but required in type 'DeclaredCategory'.",
  },
  baseless: {
    declares: `{ basis: "whim", ${SAID}, holds: ["health"], ${ON_CONSENT} }`,
    at: "basis",
    says: "Type '\"whim\"' is not assignable to type 'LegalBasis'.",
  },
  wordless: {
    declares: `{ basis: 1, ${SAID}, holds: ["identifiers"] }`,
    at: "basis",
    says: "Type 'number' is not assignable to type 'LegalBasis'.",
  },
  unbounded: {
    declares: `{ basis: "contract", purposes: ["Serve them"], sources: ["data-subject"], holds: ["criminal-records"], ${BY_LAW} }`,
    at: "unbounded",
    says: 'Property \'retention\' is missing in type \'{ basis: "contract"; purposes: [string]; sources: ["data-subject"]; holds: "criminal-records"[]; criminal: { authority: "law"; }; }\' but required in type \'DeclaredCategory\'.',
  },
  unpurposed: {
    declares: `{ basis: "contract", retention: "1y", holds: ["identifiers"] }`,
    at: "unpurposed",
    says: 'Type \'{ basis: "contract"; retention: "1y"; holds: "identifiers"[]; }\' is missing the following properties from type \'DeclaredCategory\': purposes, sources',
  },
  overspelled: {
    declares: `{ ${CONTRACT}, holds: ["identifiers"], retird: true }`,
    at: "retird",
    says: "Object literal may only specify known properties, but 'retird' does not exist in type '(DeclaredCategory & HoldsNeither) | (DeclaredCategory & HoldsAny & WithSpecialAndCriminal) | (DeclaredCategory & ... 1 more ... & WithSpecial) | (DeclaredCategory & ... 1 more ... & WithCriminal)'. Did you mean to write 'retired'?",
  },
  unexempt: {
    declares: `{ ${CONTRACT}, holds: ["identifiers"], erasureExemption: "whim" }`,
    at: "erasureExemption",
    says: "Type '\"whim\"' is not assignable to type 'DeclaredErasureExemption'.",
  },
  worded: {
    declares: `{ ${CONTRACT}, holds: ["health"], special: "explicit-consent" }`,
    at: "special",
    says: "Type 'string' is not assignable to type 'SpecialCategoryData'.",
  },
  conditionless: {
    declares: `{ ${CONTRACT}, holds: ["health"], special: {} }`,
    at: "special",
    says: "Property 'condition' is missing in type '{}' but required in type 'SpecialCategoryData'.",
  },
  mistyped: {
    declares: `{ ${CONTRACT}, holds: ["health"], special: { conditon: "explicit-consent" } }`,
    at: "conditon",
    says: "Object literal may only specify known properties, but 'conditon' does not exist in type 'SpecialCategoryData'. Did you mean to write 'condition'?",
  },
  overconditioned: {
    declares: `{ ${CONTRACT}, holds: ["health"], special: { condition: "explicit-consent", extra: 1 } }`,
    at: "extra",
    says: "Object literal may only specify known properties, and 'extra' does not exist in type 'SpecialCategoryData'.",
  },
  conditionNamed: {
    declares: `{ ${CONTRACT}, holds: ["health"], special: { gdpr: { condition: "whim" } } }`,
    at: "gdpr",
    says: "Object literal may only specify known properties, and 'gdpr' does not exist in type 'SpecialCategoryData'.",
  },
  authorityless: {
    declares: `{ ${CONTRACT}, holds: ["criminal-records"], criminal: {} }`,
    at: "criminal",
    says: "Property 'authority' is missing in type '{}' but required in type 'CriminalOffenceData'.",
  },
} as const;
const FAULTY_DECISIONS = {
  ungrounded: {
    declares: `{ ${DECIDED} }`,
    at: "ungrounded",
    says: "Property 'ground' is missing in type '{ categories: [string]; logic: string; significance: string; consequences: string; profiling: true; }' but required in type 'AutomatedDecision<string>'.",
  },
  groundless: {
    declares: `{ ${DECIDED}, ground: "whim" }`,
    at: "ground",
    says: "Type '\"whim\"' is not assignable to type 'AutomatedDecisionGround'.",
  },
  groundWordless: {
    declares: `{ ${DECIDED}, ground: 1 }`,
    at: "ground",
    says: "Type 'number' is not assignable to type 'AutomatedDecisionGround'.",
  },
  illogical: {
    declares: `{ categories: ["default"], significance: "Credit", consequences: "None", profiling: true, ground: "contract" }`,
    at: "illogical",
    says: "Property 'logic' is missing in type '{ categories: [string]; significance: string; consequences: string; profiling: true; ground: \"contract\"; }' but required in type 'AutomatedDecision<string>'.",
  },
} as const;

// A value per law, which one law does not take.
const PER_LAW_CATEGORIES = {
  based: `{ basis: { gdpr: "contract" }, ${SAID}, holds: ["identifiers"] }`,
  rest: `{ basis: { otherwise: "contract" }, ${SAID}, holds: ["identifiers"] }`,
  conditioned: `{ ${CONTRACT}, holds: ["health"], special: { gdpr: { condition: "explicit-consent" } } }`,
  exempt: `{ ${CONTRACT}, holds: ["identifiers"], erasureExemption: { gdpr: "legal-claims" } }`,
} as const;
const PER_LAW_DECISIONS = {
  grounded: `{ ${DECIDED}, ground: { gdpr: "contract" } }`,
} as const;

const UNDER_THE_LAW = {
  categories: {
    ...Object.fromEntries(
      Object.entries(FAULTY_CATEGORIES).map(([name, { declares }]) => [name, declares]),
    ),
    ...PER_LAW_CATEGORIES,
    accepted: CATEGORIES.accepted,
  },
  decisions: {
    ...Object.fromEntries(
      Object.entries(FAULTY_DECISIONS).map(([name, { declares }]) => [name, declares]),
    ),
    ...PER_LAW_DECISIONS,
    decided: `{ ${DECIDED}, ground: "contract" }`,
  },
};

// What a hover prints of each value a law has a say on: of a category and a decision as the
// declaration types them, and as `PersonalDataCategory` and `AutomatedDecision` read.
const SHOWN = {
  declared: "Exclude<PersonalData.Categories[string], { readonly holds: undefined }>",
  decision: "PersonalData.AutomatedDecisions[string]",
  read: "PersonalDataCategory",
  readDecision: "AutomatedDecision",
} as const;
const HOVERED = {
  "declared.basis": "LegalBasis",
  "declared.special": "SpecialCategoryData | undefined",
  "declared.criminal": "CriminalOffenceData | undefined",
  "declared.erasureExemption": "DeclaredErasureExemption | undefined",
  "decision.ground": "AutomatedDecisionGround",
  "read.basis": "LegalBasis",
  "read.special": "SpecialCategoryData | undefined",
  "read.criminal": "CriminalOffenceData | undefined",
  "read.erasureExemption": "DeclaredErasureExemption | undefined",
  "readDecision.ground": "AutomatedDecisionGround",
} as const;

const FILES = {
  "declared.ts": [
    'import type { PersonalDataCategories } from "@bounda-dev/core";',
    ...Object.entries(CATEGORIES).map(
      ([name, category]) =>
        `export const ${name} = { ${name}: ${category} } satisfies PersonalDataCategories;`,
    ),
  ],
  "generated.ts": [
    'import type * as core from "@bounda-dev/core";',
    'import type { PersonalDataLaws } from "@bounda-dev/core/law";',
    "export declare namespace PersonalData {",
    "  type Laws = PersonalDataLaws;",
    '  type Categories = core.PersonalDataCategoriesOf<typeof import("./underthelaw.ts")>;',
    '  type AutomatedDecisions = core.AutomatedDecisionsOf<typeof import("./underthelaw.ts")>;',
    "}",
  ],
  // As the generator types `bounda.personal-data.ts`, under the GDPR alone.
  "underthelaw.ts": [
    'import type { AutomatedDecision, PersonalDataCategory } from "@bounda-dev/core";',
    'import type { PersonalData } from "./generated.ts";',
    'export const laws = ["gdpr"] satisfies PersonalData.Laws;',
    "export const categories = {} satisfies PersonalData.Categories;",
    "export const automatedDecisions = {} satisfies PersonalData.AutomatedDecisions;",
    ...Object.entries(UNDER_THE_LAW.categories).map(
      ([name, category]) =>
        `export const ${name} = { ${name}: ${category} } satisfies PersonalData.Categories;`,
    ),
    ...Object.entries(UNDER_THE_LAW.decisions).map(
      ([name, decision]) =>
        `export const ${name} = { ${name}: ${decision} } satisfies PersonalData.AutomatedDecisions;`,
    ),
    "declare function show<Value>(value: Value): { readonly is: Value };",
    ...Object.entries(SHOWN).map(([name, type]) => `declare const ${name}: ${type};`),
    ...Object.keys(HOVERED).map(
      (value) => `export const ${value.replace(".", "_")}: 0 = show(${value});`,
    ),
  ],
} as const;

interface CompileError {
  // What the error underlines, to the end of its word.
  readonly at: string;
  // The deepest line of its message, which says what is wrong with what is declared.
  readonly says: string;
}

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
  directory = await mkdtemp(join(tmpdir(), "bounda-personal-data-errors-"));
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
    const [, file = first, row, column, message = first] =
      /([\w.]+)\((\d+),(\d+)\): error TS\d+: (.*)$/.exec(first) ?? [];
    const line = FILES[file as keyof typeof FILES]?.[Number(row) - 1] ?? "";
    const [, name = first] = /^export const (\w+)/.exec(line) ?? [];
    const [at = ""] = /^"?[\w-]+"?/.exec(line.slice(Number(column) - 1)) ?? [];
    const says = (deeper.at(-1) ?? message).trim();
    const known = errors.get(file) ?? new Map<string, readonly CompileError[]>();
    errors.set(file, known.set(name, [...(known.get(name) ?? []), { at, says }]));
  }
});

afterAll(() => rm(directory, { recursive: true, force: true }));

describe("what the compiler says of a category of bounda.personal-data.ts", () => {
  const missing = (property: string) => new RegExp(`^Property '${property}' is missing in type`);

  it.each([
    ["holds, when it does not say what it holds", "unheld", "unheld", missing("holds")],
    ["the basis it leaves out", "unbased", "unbased", missing("basis")],
    ["the retention it leaves out", "unbounded", "unbounded", missing("retention")],
    [
      "the condition of special categories of data",
      "unconditioned",
      "unconditioned",
      missing("special"),
    ],
    ["the authority of criminal data", "unauthorised", "unauthorised", missing("criminal")],
    ["the authority beside the condition", "conditionAlone", "conditionAlone", missing("criminal")],
    ["the condition beside the authority", "authorityAlone", "authorityAlone", missing("special")],
    [
      "both, when it holds both kinds of data",
      "neither",
      "neither",
      /is missing the following properties from type '.*': special, criminal$/,
    ],
    [
      "the kind it misspells",
      "misspelled",
      '"helth"',
      /^Type '"helth"' is not assignable to type 'PersonalDataKind'\. Did you mean '"health"'\?$/,
    ],
    [
      "a condition article 9(2) does not name",
      "whim",
      "condition",
      /^Type '"whim"' is not assignable to type 'SpecialCategoryCondition'\.$/,
    ],
    [
      "an authority article 10 does not name",
      "court",
      "authority",
      /^Type '"court"' is not assignable to type 'CriminalDataAuthority'\.$/,
    ],
    [
      "a basis article 6 does not name",
      "baseless",
      "basis",
      /^Type '"whim"' is not assignable to type 'LegalBasis'\.$/,
    ],
    ["a property it misspells", "overspelled", "retird", /Did you mean to write 'retired'\?$/],
  ])("names %s, where it is wrong", (_, category, at, says) => {
    expect(errors.get("declared.ts")?.get(category)).toEqual([
      { at, says: expect.stringMatching(says) },
    ]);
  });

  it("says nothing of one that gives what it holds asks for", () => {
    expect([...(errors.get("declared.ts")?.keys() ?? [])]).toEqual(
      Object.keys(CATEGORIES).filter((category) => category !== "accepted"),
    );
  });
});

describe("what the compiler says of a declaration under one law, typed as the generator types it", () => {
  const under = (name: string) => errors.get("underthelaw.ts")?.get(name);

  it.each(Object.entries({ ...FAULTY_CATEGORIES, ...FAULTY_DECISIONS }))(
    "says of %s what it said before a declaration was typed by its laws",
    (name, { at, says }) => {
      expect(under(name)).toEqual([{ at, says }]);
    },
  );

  it.each([
    ["based", "basis", "Type '{ gdpr: string; }' is not assignable to type 'LegalBasis'."],
    ["rest", "basis", "Type '{ otherwise: string; }' is not assignable to type 'LegalBasis'."],
    [
      "conditioned",
      "gdpr",
      "Object literal may only specify known properties, and 'gdpr' does not exist in type 'SpecialCategoryData'.",
    ],
    [
      "exempt",
      "erasureExemption",
      "Type '{ gdpr: string; }' is not assignable to type 'DeclaredErasureExemption'.",
    ],
    [
      "grounded",
      "ground",
      "Type '{ gdpr: string; }' is not assignable to type 'AutomatedDecisionGround'.",
    ],
  ])("refuses a value per law, as %s, which is for two laws or more", (name, at, says) => {
    expect(under(name)).toEqual([{ at, says }]);
  });

  it("says nothing of a category and a decision that give what the law asks for", () => {
    expect(under("accepted")).toBeUndefined();
    expect(under("decided")).toBeUndefined();
  });

  it.each(Object.entries(HOVERED))(
    "prints %s as the value alone, as it did before laws",
    (shown, type) => {
      const name = shown.replace(".", "_");
      expect(under(name)).toEqual([
        { at: name, says: `Type '{ readonly is: ${type}; }' is not assignable to type '0'.` },
      ]);
    },
  );
});
