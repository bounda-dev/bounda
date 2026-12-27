import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const source = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

const SAID = 'retention: "1y"; purposes: ["Serve them"]; sources: ["data-subject"]';
const PLAIN = `${SAID}; holds: ["identifiers"]`;
const HEALTH = `${SAID}; holds: ["health"]`;
const PASSPORT = `${SAID}; holds: ["government-ids"]`;
const DECIDED =
  'categories: ["used"]; logic: "A score"; significance: "Credit"; consequences: "None"; profiling: true';

const declaration = (laws: string, category: string, decision?: string): string =>
  `{ readonly laws: [${laws}]; readonly categories: { used: { ${category} } }; readonly automatedDecisions: {${decision === undefined ? "" : ` scoring: { ${DECIDED}; ${decision} } `}} }`;

const californian = (category: string, decision?: string) =>
  declaration('"ccpa"', category, decision);
const both = (category: string, decision?: string) =>
  declaration('"gdpr", "ccpa"', category, decision);
const five = (category: string, decision?: string) =>
  declaration('"gdpr", "uk-gdpr", "fadp", "lgpd", "ccpa"', category, decision);

const RESEARCHED = 'erasureExemption: "consented-research"';
const INFERRED = 'processedFor: ["inferring-characteristics"]';
const HOUSED = 'about: "housing"';

const CATEGORY = 'bounda.personal-data.ts: category "used"';
const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';
const UNRESEARCHED = `${CATEGORY} claims consented-research (section 1798.105(d)(6)), which needs one of "scientific-or-historical-research", "statistics" in processedFor`;
const UNDECIDED =
  "bounda.personal-data.ts declares an automated decision without its categories, logic, significance, consequences, profiling or ground, or with an about Bounda does not know";
// As far as the compiler prints it.
const UNKNOWN =
  "bounda.personal-data.ts declares a category without a basis Bounda knows, a retention, a purpose or a source, without holds, the kinds of data it contains, or naming one there Bounda does not know, with special or criminal data without a condition or authority Bounda knows, or with a purpose in processedFor or an e...";

// Each declaration, with what `.bounda/types.ts` says of it: `true` for one the law admits.
const CASES: Readonly<Record<string, readonly [declaration: string, says: string | true]>> = {
  "a category with no basis": [californian(PLAIN), true],
  "an obligation": [californian(`basis: "legal-obligation"; ${PLAIN}`), true],
  "a basis of another law": [californian(`basis: "contract"; ${PLAIN}`), UNKNOWN],
  "sensitive data, of which it asks nothing": [californian(HEALTH), true],
  "a condition, which it has not": [
    californian(`${HEALTH}; special: { condition: "explicit-consent" }`),
    `${CATEGORY} gives its special, which no law the app is under has: leave special out`,
  ],
  claims: [californian(`${PLAIN}; erasureExemption: "legal-claims"`), true],
  "an exemption of another law": [
    californian(`${PLAIN}; erasureExemption: "public-health"`),
    UNKNOWN,
  ],
  "research with a purpose of research": [
    californian(`${PLAIN}; processedFor: ["statistics"]; ${RESEARCHED}`),
    true,
  ],
  "research without one": [californian(`${PLAIN}; ${RESEARCHED}`), UNRESEARCHED],
  "research to infer characteristics alone": [
    californian(`${PLAIN}; ${INFERRED}; ${RESEARCHED}`),
    UNRESEARCHED,
  ],
  "characteristics inferred from what is not sensitive": [
    californian(`${PLAIN}; ${INFERRED}`),
    true,
  ],
  "characteristics inferred from an account's number alone": [
    californian(`${SAID}; holds: ["bank-or-card-numbers"]; ${INFERRED}`),
    true,
  ],
  "characteristics inferred from what is sensitive": [
    californian(`${SAID}; holds: ["purchases", "health"]; ${INFERRED}`),
    `${CATEGORY} holds sensitive personal information (section 1798.140(ae)) and is processed for inferring-characteristics, which gives the person a right to limit it that Bounda has no way for yet (section 1798.121): infer from a category that holds none, or leave inferring-characteristi...`,
  ],
  "what is never disclosed beside the rest": [
    californian(`${SAID}; holds: ["identifiers", "government-ids"]`),
    `${CATEGORY} holds what ccpa never discloses in an export beside other data: declare two categories`,
  ],
  "what is never disclosed, apart": [californian(PASSPORT), true],
  "a decision that says what it is about": [californian(PLAIN, HOUSED), true],
  "a decision about anything else": [californian(PLAIN, 'about: "other"'), true],
  "a decision that does not": [
    californian(PLAIN, 'measures: "A person reviews it"'),
    `${DECISION} must say in about what it decides, which ccpa asks`,
  ],
  "a decision about what the rules do not name": [californian(PLAIN, 'about: "credit"'), UNDECIDED],
  "a decision with a ground": [californian(PLAIN, `${HOUSED}; ground: "contract"`), UNDECIDED],
  "a decision under the GDPR alone that says what it is about": [
    declaration('"gdpr"', `basis: "contract"; ${PLAIN}`, `ground: "contract"; ${HOUSED}`),
    `${DECISION} gives its about, which no law the app is under has: leave about out`,
  ],
  "beside the GDPR, a basis given alone, which the GDPR reads": [
    both(`basis: "contract"; ${PLAIN}`),
    true,
  ],
  "beside the GDPR, an obligation given alone": [
    both(`basis: "legal-obligation"; ${PLAIN}`),
    `${CATEGORY} gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, ccpa: … }, where ccpa may be left out`,
  ],
  "beside the GDPR, the obligation of each": [
    both(`basis: { gdpr: "legal-obligation"; ccpa: "legal-obligation" }; ${PLAIN}`),
    true,
  ],
  "beside the GDPR, the obligation of one alone": [
    both(`basis: { gdpr: "legal-obligation" }; ${PLAIN}`),
    true,
  ],
  "beside the GDPR, a basis of the GDPR's under ccpa": [
    both(`basis: { gdpr: "contract"; ccpa: "contract" }; ${PLAIN}`),
    `${CATEGORY} gives its basis "contract" under ccpa, which ccpa does not admit`,
  ],
  "beside the GDPR, no basis": [both(PLAIN), UNKNOWN],
  "beside the GDPR, an exemption it does not keep": [
    both(
      `basis: "contract"; ${HEALTH}; special: { gdpr: { condition: "public-health" } }; erasureExemption: { gdpr: "public-health" }`,
    ),
    `${CATEGORY} claims an erasureExemption under gdpr, while ccpa does not keep it, so a forgetting erases it: declare what keeps it under ccpa, or leave erasureExemption out`,
  ],
  "beside the GDPR, what is never disclosed beside the rest": [
    both(`basis: "contract"; ${SAID}; holds: ["identifiers", "credentials"]`),
    `${CATEGORY}, under ccpa, holds what ccpa never discloses in an export beside other data: declare two categories`,
  ],
  "beside the GDPR, what a decision is about, given by its name": [
    both(`basis: "contract"; ${PLAIN}`, `ground: "contract"; about: { ccpa: "housing" }`),
    true,
  ],
  "beside the GDPR, what a decision is about given for the GDPR": [
    both(
      `basis: "contract"; ${PLAIN}`,
      `ground: "contract"; about: { gdpr: "housing"; ccpa: "housing" }`,
    ),
    `${DECISION} gives its about for gdpr, which has no about of its own: leave gdpr out`,
  ],
  "under the five laws, a contract and a decision": [
    five(`basis: "contract"; ${PLAIN}`, `ground: { gdpr: "contract" }; ${HOUSED}`),
    true,
  ],
};

// What the compiler says where a declaration is written, a category a line.
const COMMAS = (text: string) => text.replaceAll(";", ",");
const WRITTEN = {
  plain: `{ ${COMMAS(PLAIN)} }`,
  based: `{ basis: "contract", ${COMMAS(PLAIN)} }`,
  conditioned: `{ ${COMMAS(HEALTH)}, special: { condition: "explicit-consent" } }`,
} as const;

const GENERATED = `
import type * as core from "@bounda-dev/core";
export declare namespace PersonalData {
  type Categories = core.PersonalDataCategoriesOf<typeof import("./declared.ts")>;
}
`;

const names = Object.keys(CASES);

const FILES = {
  "checked.ts": [
    'import type { DeclaresPersonalData } from "@bounda-dev/core";',
    "type Expect<Check extends true> = Check;",
    ...names.map(
      (name, index) => `export type c${index} = Expect<DeclaresPersonalData<${CASES[name]?.[0]}>>;`,
    ),
  ],
  "generated.ts": GENERATED.trim().split("\n"),
  "declared.ts": [
    'import type { PersonalData } from "./generated.ts";',
    'export const laws = ["ccpa"] as const;',
    "export const categories = {",
    ...Object.entries(WRITTEN).map(([name, category]) => `  ${name}: ${category},`),
    "} satisfies PersonalData.Categories;",
  ],
} as const;

let directory: string;
let said: ReadonlyMap<string, string>;

const compile = (project: string): Promise<string> =>
  new Promise((resolve) => {
    execFile(
      process.execPath,
      [join(REPO, "node_modules/typescript/bin/tsc"), "--pretty", "false", "-p", project],
      (_, stdout) => resolve(stdout),
    );
  });

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "bounda-ccpa-errors-"));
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
        paths: { "@bounda-dev/core": [source("personal-data.ts")] },
      },
      include: Object.keys(FILES),
    }),
  );
  const output = await compile(join(directory, "tsconfig.json"));
  said = new Map(
    output
      .trim()
      .split(/\r?\n(?! )/)
      .map((error) => {
        const [first = "", ...deeper] = error.split(/\r?\n/);
        const [, file = first, row = "0"] = /([\w.]+)\((\d+),\d+\): error/.exec(first) ?? [];
        return [
          `${file} ${row}`,
          (deeper.at(-1) ?? first).replace(/^.*?: error TS\d+: /, "").trim(),
        ] as const;
      }),
  );
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

describe("what the generated check says of a declaration under the CCPA", () => {
  it.each(names)("%s", (name) => {
    const expected = CASES[name]?.[1];
    expect(said.get(`checked.ts ${names.indexOf(name) + 3}`)).toBe(
      expected === true
        ? undefined
        : `Type '${JSON.stringify(expected).replace('..."', "...")}' does not satisfy the constraint 'true'.`,
    );
  });
});

describe("what the compiler says of a declaration under the CCPA where it is written", () => {
  it("takes a category with no basis, and none of another law's", () => {
    expect([...said].filter(([at]) => at.startsWith("declared.ts"))).toEqual([
      ["declared.ts 5", expect.stringContaining("legal-obligation")],
      ["declared.ts 6", expect.stringContaining("special")],
    ]);
  });
});
