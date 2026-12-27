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
const VOICE = `${SAID}; holds: ["biometric-not-identifying"]`;
const DECIDED =
  'categories: ["used"]; logic: "A score"; significance: "Credit"; consequences: "None"; profiling: true';

const declaration = (laws: string, category: string, decision?: string): string =>
  `{ readonly laws: [${laws}]; readonly categories: { used: { ${category} } }; readonly automatedDecisions: {${decision === undefined ? "" : ` scoring: { ${DECIDED}; ${decision} } `}} }`;

const brazilian = (category: string, decision?: string) =>
  declaration('"lgpd"', category, decision);
const both = (category: string, decision?: string) =>
  declaration('"gdpr", "lgpd"', category, decision);
const british = (category: string, decision?: string) =>
  declaration('"uk-gdpr", "lgpd"', category, decision);
const four = (category: string) => declaration('"gdpr", "uk-gdpr", "fadp", "lgpd"', category);

const CLAIMS = 'special: { condition: "legal-claims" }';
const STUDIED = 'processedFor: ["statistics"]; erasureExemption: "research-body"';
const VOICE_ON_CLAIMS = 'special: { lgpd: { condition: "legal-claims" } }';

const CATEGORY = 'bounda.personal-data.ts: category "used"';
const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';
const UNGROUNDED = `${DECISION} gives its ground, while it decides on no special categories of data, which alone need one under the laws the app is under: leave ground out`;
// As far as the compiler prints it.
const UNKNOWN =
  "bounda.personal-data.ts declares a category without a basis Bounda knows, a retention, a purpose or a source, without holds, the kinds of data it contains, or naming one there Bounda does not know, with special or criminal data without a condition or authority Bounda knows, or with a purpose in processedFor or an e...";

// Each declaration, with what `.bounda/types.ts` says of it: `true` for one the law admits.
const CASES: Readonly<Record<string, readonly [declaration: string, says: string | true]>> = {
  "a basis of article 7": [brazilian(`basis: "credit-protection"; ${PLAIN}`), true],
  "a category without a basis": [brazilian(PLAIN), `${CATEGORY} must name its basis`],
  "a basis of the GDPR alone": [brazilian(`basis: "public-task"; ${PLAIN}`), UNKNOWN],
  "sensitive data on a condition": [brazilian(`${HEALTH}; ${CLAIMS}`), true],
  "sensitive data with nothing said of it": [brazilian(HEALTH), UNKNOWN],
  "sensitive data on a basis": [
    brazilian(`basis: "contract"; ${HEALTH}`),
    `${CATEGORY} gives its basis, which no law the app is under reads beside the condition in special: leave basis out`,
  ],
  "a basis beside the condition": [
    brazilian(`basis: "contract"; ${HEALTH}; ${CLAIMS}`),
    `${CATEGORY} gives its basis, which no law the app is under reads beside the condition in special: leave basis out`,
  ],
  "a condition of the GDPR alone": [
    brazilian(`${HEALTH}; special: { condition: "made-public" }`),
    UNKNOWN,
  ],
  "sensitive data on the rights of a contract": [
    brazilian(`${HEALTH}; special: { condition: "contract-rights" }`),
    true,
  ],
  "beside the GDPR, an exemption that the rights of a contract do not keep": [
    both(
      `basis: "contract"; ${HEALTH}; special: { gdpr: { condition: "public-health" }; lgpd: { condition: "contract-rights" } }; erasureExemption: { gdpr: "public-health" }`,
    ),
    `${CATEGORY} claims an erasureExemption under gdpr, while lgpd does not keep it, so a forgetting erases it: declare what keeps it under lgpd, or leave erasureExemption out`,
  ],
  "biometric data that does not identify": [brazilian(`${VOICE}; ${CLAIMS}`), true],
  "a condition on data that is not sensitive": [
    brazilian(`basis: "contract"; ${PLAIN}; ${CLAIMS}`),
    `${CATEGORY} gives special, while its holds names no sensitive personal data (article 5(II)): leave special out, or add to holds what it contains`,
  ],
  "an authority, which the law has not": [
    brazilian(
      `basis: "contract"; ${SAID}; holds: ["criminal-records"]; criminal: { authority: "law" }`,
    ),
    `${CATEGORY} gives its criminal, which no law the app is under has: leave criminal out`,
  ],
  "research with a purpose of research": [
    brazilian(`basis: "legitimate-interests"; ${PLAIN}; ${STUDIED}`),
    true,
  ],
  "research without one": [
    brazilian(`basis: "legitimate-interests"; ${PLAIN}; erasureExemption: "research-body"`),
    `${CATEGORY} claims research-body (article 16(II)), which needs one of "scientific-or-historical-research", "statistics" in processedFor`,
  ],
  "research for archiving alone": [
    brazilian(
      `basis: "legitimate-interests"; ${PLAIN}; processedFor: ["archiving-in-the-public-interest"]; erasureExemption: "research-body"`,
    ),
    `${CATEGORY} claims research-body (article 16(II)), which needs one of "scientific-or-historical-research", "statistics" in processedFor`,
  ],
  "research on consent": [
    brazilian(`basis: "consent"; ${PLAIN}; ${STUDIED}`),
    `${CATEGORY} is on consent, which a withdrawal ends, and cannot claim an erasureExemption`,
  ],
  "research on explicit consent": [
    brazilian(`${HEALTH}; special: { condition: "explicit-consent" }; ${STUDIED}`),
    `${CATEGORY} is on consent, which a withdrawal ends, and cannot claim an erasureExemption`,
  ],
  "a decision without a ground": [
    brazilian(`basis: "contract"; ${PLAIN}`, 'measures: "A person reviews it"'),
    true,
  ],
  "a decision with one": [
    brazilian(`basis: "contract"; ${PLAIN}`, 'ground: "contract"'),
    `${DECISION} gives its ground, which no law the app is under has: leave ground out`,
  ],
  "beside the GDPR, a basis for both": [both(`basis: "contract"; ${PLAIN}`), true],
  "beside the GDPR, an obligation given both": [
    both(`basis: "legal-obligation"; ${PLAIN}`),
    `${CATEGORY} gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, lgpd: … }`,
  ],
  "beside the GDPR, the obligation of each": [
    both(`basis: { gdpr: "legal-obligation"; lgpd: "legal-obligation" }; ${PLAIN}`),
    true,
  ],
  "beside the GDPR, the obligation of one alone": [
    both(`basis: { gdpr: "legal-obligation" }; ${PLAIN}`),
    `${CATEGORY} gives its basis under gdpr and leaves lgpd unanswered: add lgpd, or otherwise for the laws not named`,
  ],
  "beside the GDPR, sensitive data, whose basis the GDPR alone reads": [
    both(`basis: { gdpr: "public-task" }; ${HEALTH}; ${CLAIMS}`),
    true,
  ],
  "beside the GDPR, that basis given lgpd": [
    both(`basis: { gdpr: "contract"; lgpd: "contract" }; ${HEALTH}; ${CLAIMS}`),
    `${CATEGORY} gives its basis for lgpd, which reads the condition in special in its place: leave lgpd out`,
  ],
  "beside the GDPR, a condition each has a word for": [
    both(
      `basis: "contract"; ${HEALTH}; special: { gdpr: { condition: "health-or-social-care" }; lgpd: { condition: "health-care" } }`,
    ),
    true,
  ],
  "beside the GDPR, biometric data that does not identify, which lgpd alone asks of": [
    both(`basis: "contract"; ${VOICE}; ${VOICE_ON_CLAIMS}`),
    true,
  ],
  "beside the GDPR, such data with nothing said of it": [
    both(`basis: "contract"; ${VOICE}`),
    UNKNOWN,
  ],
  "beside the GDPR, a condition given it on such data": [
    both(
      `basis: "contract"; ${VOICE}; special: { gdpr: { condition: "legal-claims" }; lgpd: { condition: "legal-claims" } }`,
    ),
    `${CATEGORY} gives its special for gdpr, which asks for none of what it holds: leave gdpr out`,
  ],
  "beside the GDPR, a ground, which it alone reads": [
    both(`basis: "contract"; ${PLAIN}`, 'ground: { gdpr: "law" }'),
    true,
  ],
  "beside the UK GDPR, a ground on no special data, which neither asks for": [
    british(`basis: "contract"; ${PLAIN}`, 'ground: "contract"'),
    UNGROUNDED,
  ],
  "beside the UK GDPR, such a ground under its name": [
    british(`basis: "contract"; ${PLAIN}`, 'ground: { "uk-gdpr": "contract" }'),
    UNGROUNDED,
  ],
  "beside the UK GDPR, a decision on no special data without one": [
    british(`basis: "contract"; ${PLAIN}`, 'measures: "A person reviews it"'),
    true,
  ],
  "beside the UK GDPR, a ground on special data": [
    british(
      `basis: "consent"; ${HEALTH}; special: { condition: "explicit-consent" }`,
      'ground: { "uk-gdpr": "explicit-consent" }; measures: "A person reviews it"',
    ),
    true,
  ],
  "what the GDPR requires kept and lgpd ends": [
    both(`basis: { gdpr: "legal-obligation"; lgpd: "consent" }; ${PLAIN}`),
    `${CATEGORY} must be kept under gdpr, while under lgpd it is on consent, which a withdrawal ends: declare two categories`,
  ],
  "what the GDPR requires kept and lgpd ends by its condition": [
    both(
      `basis: { gdpr: "legal-obligation" }; ${HEALTH}; special: { gdpr: { condition: "legal-claims" }; lgpd: { condition: "explicit-consent" } }`,
    ),
    `${CATEGORY} must be kept under gdpr, while under lgpd its sensitive personal data rest on explicit-consent, which a withdrawal ends: declare two categories`,
  ],
  "what lgpd requires kept by its condition and the GDPR ends": [
    both(`basis: "consent"; ${VOICE}; special: { lgpd: { condition: "legal-obligation" } }`),
    `${CATEGORY} must be kept under lgpd, while under gdpr it is on consent, which a withdrawal ends: declare two categories`,
  ],
  "under the four laws, a contract": [four(`basis: "contract"; ${PLAIN}`), true],
  "under the four laws, sensitive data on claims": [
    four(`basis: "contract"; ${HEALTH}; ${CLAIMS}; erasureExemption: { fadp: "legal-claims" }`),
    true,
  ],
  "under the four laws, such claims where the condition for lgpd keeps nothing": [
    four(
      `basis: "contract"; ${HEALTH}; special: { lgpd: { condition: "health-care" }; otherwise: { condition: "legal-claims" } }; erasureExemption: { fadp: "legal-claims" }`,
    ),
    `${CATEGORY} claims an erasureExemption under fadp, while lgpd does not keep it, so a forgetting erases it: declare what keeps it under lgpd, or leave erasureExemption out`,
  ],
};

// What the compiler says where a declaration is written, a category a line.
const COMMAS = (text: string) => text.replaceAll(";", ",");
const WRITTEN = {
  held: `{ ${COMMAS(HEALTH)}, ${CLAIMS} }`,
  based: `{ basis: "contract", ${COMMAS(HEALTH)}, ${CLAIMS} }`,
  unconditioned: `{ ${COMMAS(VOICE)} }`,
  baseless: `{ ${COMMAS(PLAIN)} }`,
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
    'export const laws = ["lgpd"] as const;',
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
  directory = await mkdtemp(join(tmpdir(), "bounda-lgpd-errors-"));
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

describe("what the generated check says of a declaration under the LGPD", () => {
  it.each(names)("%s", (name) => {
    const expected = CASES[name]?.[1];
    expect(said.get(`checked.ts ${names.indexOf(name) + 3}`)).toBe(
      expected === true
        ? undefined
        : `Type '${JSON.stringify(expected).replace('..."', "...")}' does not satisfy the constraint 'true'.`,
    );
  });
});

describe("what the compiler says of a declaration under the LGPD where it is written", () => {
  it("asks for the condition of sensitive data in place of a basis, and for a basis of any other", () => {
    expect([...said].filter(([at]) => at.startsWith("declared.ts"))).toEqual([
      ["declared.ts 5", expect.stringContaining("none: the condition in special stands in for it")],
      ["declared.ts 6", expect.stringContaining("Property 'special' is missing")],
      ["declared.ts 7", expect.stringContaining("Property 'basis' is missing")],
    ]);
  });
});
