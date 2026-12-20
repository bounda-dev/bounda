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

// What only a declaration typed by the laws it names says otherwise, or can declare.
const UNDER_THE_LAW = {
  ...CATEGORIES,
  mistyped: `{ ${CONTRACT}, holds: ["health"], special: { conditon: "explicit-consent" } }`,
  conditionless: `{ ${CONTRACT}, holds: ["health"], special: {} }`,
  worded: `{ ${CONTRACT}, holds: ["health"], special: "explicit-consent" }`,
  unexempt: `{ ${CONTRACT}, holds: ["identifiers"], erasureExemption: "whim" }`,
  named: `{ basis: { gdpr: "contract" }, ${SAID}, holds: ["health"], special: { gdpr: { condition: "explicit-consent" } } }`,
  namedWhim: `{ ${CONTRACT}, holds: ["health"], special: { gdpr: { condition: "whim" } } }`,
  namedBaseless: `{ basis: { gdpr: "whim" }, ${SAID}, holds: ["identifiers"] }`,
  notALaw: `{ basis: { gdpr: "contract", other: "contract" }, ${SAID}, holds: ["identifiers"] }`,
} as const;

const DECIDED =
  'categories: ["default"], logic: "A score", significance: "Credit", consequences: "None", profiling: true';

const DECISIONS = {
  grounded: `{ ${DECIDED}, ground: "contract" }`,
  groundedNamed: `{ ${DECIDED}, ground: { gdpr: "contract" } }`,
  ungrounded: `{ ${DECIDED} }`,
  groundless: `{ ${DECIDED}, ground: "whim" }`,
} as const;

// What a hover prints of each value a law has a say on: of a category and a decision as the
// declaration types them, and as `PersonalDataCategory` and `AutomatedDecision` read.
const SHOWN = {
  declared: "PersonalData.Categories[string]",
  decided: "PersonalData.AutomatedDecisions[string]",
  read: "PersonalDataCategory",
  decision: "AutomatedDecision",
} as const;
const HOVERED = [
  "declared.basis",
  "declared.special",
  "declared.criminal",
  "declared.erasureExemption",
  "decided.ground",
  "read.basis",
  "read.special",
  "read.criminal",
  "read.erasureExemption",
  "decision.ground",
] as const;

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
    ...Object.entries(UNDER_THE_LAW).map(
      ([name, category]) =>
        `export const ${name} = { ${name}: ${category} } satisfies PersonalData.Categories;`,
    ),
    ...Object.entries(DECISIONS).map(
      ([name, decision]) =>
        `export const ${name} = { ${name}: ${decision} } satisfies PersonalData.AutomatedDecisions;`,
    ),
    "declare function show<Value>(value: Value): { readonly is: Value };",
    ...Object.entries(SHOWN).map(([name, type]) => `declare const ${name}: ${type};`),
    ...HOVERED.map((value) => `export const ${value.replace(".", "_")}: 0 = show(${value});`),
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

describe("what the compiler says of a declaration typed by its one law, as the generator types it", () => {
  const under = (name: string) => errors.get("underthelaw.ts")?.get(name);
  const CATEGORY = `'DeclaredCategoryUnder<["gdpr"]>'`;

  it.each([
    ["the basis it leaves out", "unbased", "unbased", `but required in type ${CATEGORY}.`],
    ["the retention it leaves out", "unbounded", "unbounded", `but required in type ${CATEGORY}.`],
    [
      "a basis the law does not name: the word, or the object under the law's name",
      "baseless",
      "basis",
      "Type '\"whim\"' is not assignable to type '{ readonly gdpr: LegalBasis; } | LegalBasis'.",
    ],
    [
      "a basis the law does not name, under its name",
      "namedBaseless",
      "gdpr",
      "Type '\"whim\"' is not assignable to type 'LegalBasis'.",
    ],
    [
      "a condition the law does not name, under its name",
      "namedWhim",
      "condition",
      "Type '\"whim\"' is not assignable to type 'SpecialCategoryCondition'.",
    ],
    [
      "a property of special it misspells",
      "mistyped",
      "conditon",
      "Object literal may only specify known properties, and 'conditon' does not exist in type 'SpecialCategoryData | { readonly gdpr: SpecialCategoryData; }'.",
    ],
    [
      "a special without its condition, which it does not name",
      "conditionless",
      "special",
      "Type '{}' is not assignable to type 'SpecialCategoryData | { readonly gdpr: SpecialCategoryData; }'.",
    ],
    [
      "a special that is its condition's word",
      "worded",
      "special",
      "Type 'string' is not assignable to type 'SpecialCategoryData | { readonly gdpr: SpecialCategoryData; }'.",
    ],
    [
      "an exemption the law does not name",
      "unexempt",
      "erasureExemption",
      "Type '\"whim\"' is not assignable to type '{ readonly gdpr: DeclaredErasureExemption; } | DeclaredErasureExemption'.",
    ],
    [
      "a law the app is not under",
      "notALaw",
      "other",
      "Object literal may only specify known properties, and 'other' does not exist in type '{ readonly gdpr: LegalBasis; }'.",
    ],
    [
      "the ground a decision leaves out",
      "ungrounded",
      "ungrounded",
      `but required in type 'AutomatedDecisionUnder<string, ["gdpr"]>'.`,
    ],
    [
      "a ground the law does not name",
      "groundless",
      "ground",
      "Type '\"whim\"' is not assignable to type '{ readonly gdpr: AutomatedDecisionGround; } | AutomatedDecisionGround'.",
    ],
  ])("names %s", (_, declared, at, says) => {
    expect(under(declared)).toEqual([{ at, says: expect.stringContaining(says) }]);
  });

  it("says of the rest what it says of a category typed as PersonalDataCategories", () => {
    const same = Object.keys(CATEGORIES).filter(
      (category) =>
        !["accepted", "unbased", "unbounded", "baseless", "overspelled"].includes(category),
    );
    for (const category of same) {
      expect(under(category)).toEqual(errors.get("declared.ts")?.get(category));
    }
    expect(under("overspelled")).toEqual([
      { at: "retird", says: expect.stringMatching(/Did you mean to write 'retired'\?$/) },
    ]);
  });

  it("says nothing of a value given alone or under the law's name", () => {
    for (const fine of ["accepted", "named", "grounded", "groundedNamed"]) {
      expect(under(fine)).toBeUndefined();
    }
  });

  it.each([
    ["declared_basis", "{ readonly gdpr: LegalBasis; } | LegalBasis"],
    [
      "declared_special",
      "SpecialCategoryData | { readonly gdpr: SpecialCategoryData; } | undefined",
    ],
    [
      "declared_criminal",
      "CriminalOffenceData | { readonly gdpr: CriminalOffenceData; } | undefined",
    ],
    [
      "declared_erasureExemption",
      "{ readonly gdpr: DeclaredErasureExemption; } | DeclaredErasureExemption | undefined",
    ],
    ["decided_ground", "{ readonly gdpr: AutomatedDecisionGround; } | AutomatedDecisionGround"],
    ["read_basis", "LegalBasis"],
    ["read_special", "SpecialCategoryData | undefined"],
    ["read_criminal", "CriminalOffenceData | undefined"],
    ["read_erasureExemption", "DeclaredErasureExemption | undefined"],
    ["decision_ground", "AutomatedDecisionGround"],
  ])(
    "prints %s as the value, with the object under the law's name only where it is declared",
    (shown, type) => {
      expect(under(shown)).toEqual([
        { at: shown, says: `Type '{ readonly is: ${type}; }' is not assignable to type '0'.` },
      ]);
    },
  );
});
