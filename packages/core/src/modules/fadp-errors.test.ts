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
const RECORDS = `${SAID}; holds: ["criminal-records"]`;
const DECIDED =
  'categories: ["used"]; logic: "A score"; significance: "Credit"; consequences: "None"; profiling: true';

const declaration = (laws: string, category: string, decision?: string): string =>
  `{ readonly laws: [${laws}]; readonly categories: { used: { ${category} } }; readonly automatedDecisions: {${decision === undefined ? "" : ` scoring: { ${DECIDED}; ${decision} } `}} }`;

const swiss = (category: string, decision?: string) => declaration('"fadp"', category, decision);
const both = (category: string, decision?: string) =>
  declaration('"gdpr", "fadp"', category, decision);
const three = (category: string) => declaration('"gdpr", "uk-gdpr", "fadp"', category);

const CLAIMS = 'special: { condition: "legal-claims" }';
const ON_CLAIMS = 'erasureExemption: { fadp: "legal-claims" }';
const IN_PUBLIC_INTEREST = 'erasureExemption: { fadp: "public-interest" }';
const CARE = 'special: { gdpr: { condition: "health-or-social-care" } }';

const CATEGORY = 'bounda.personal-data.ts: category "used"';
const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';
// As far as the compiler prints it.
const UNKNOWN =
  "bounda.personal-data.ts declares a category without a basis Bounda knows, a retention, a purpose or a source, without holds, the kinds of data it contains, or naming one there Bounda does not know, with special or criminal data without a condition or authority Bounda knows, or with a purpose in processedFor or an e...";

const unkept = (laws: string) =>
  `${CATEGORY} claims an erasureExemption under fadp, while ${laws} not keep it, so a forgetting erases it: declare what keeps it under ${laws.replace(/ do(es)?$/, "")}, or leave erasureExemption out`;

// Each declaration, with what `.bounda/types.ts` says of it: `true` for one the law admits.
const CASES: Readonly<Record<string, readonly [declaration: string, says: string | true]>> = {
  "a category without a basis": [swiss(PLAIN), true],
  "a decision without a ground": [swiss(PLAIN, 'measures: "A person reviews it"'), true],
  "a decision on explicit consent": [swiss(PLAIN, 'ground: "explicit-consent"'), true],
  "sensitive data with nothing said of it": [swiss(HEALTH), true],
  "criminal data with nothing said of it": [swiss(RECORDS), true],
  "a basis of the GDPR alone": [swiss(`basis: "public-task"; ${PLAIN}`), UNKNOWN],
  "a condition, which the law has not": [
    swiss(`${HEALTH}; ${CLAIMS}`),
    `${CATEGORY} gives its special, which no law the app is under has: leave special out`,
  ],
  "an authority, which the law has not": [
    swiss(`${RECORDS}; criminal: { authority: "law" }`),
    `${CATEGORY} gives its criminal, which no law the app is under has: leave criminal out`,
  ],
  "an exemption": [swiss(`${PLAIN}; erasureExemption: "legal-claims"`), true],
  "an exemption on consent": [
    swiss(`basis: "consent"; ${PLAIN}; erasureExemption: "legal-claims"`),
    `${CATEGORY} is on consent, which a withdrawal leaves without a basis to keep it on, and cannot claim an erasureExemption`,
  ],
  "an exemption for research without the purpose": [
    swiss(`${PLAIN}; erasureExemption: "archiving-research-or-statistics"`),
    `${CATEGORY} claims archiving-research-or-statistics (article 31(2)(e)), which needs one of "archiving-in-the-public-interest", "scientific-or-historical-research", "statistics" in processedFor`,
  ],
  "an exemption for research with it": [
    swiss(
      `${PLAIN}; processedFor: ["statistics"]; erasureExemption: "archiving-research-or-statistics"`,
    ),
    true,
  ],
  "beside the GDPR, a basis for the GDPR alone": [
    both(`basis: { gdpr: "legal-obligation" }; ${PLAIN}`),
    true,
  ],
  "beside the GDPR, one for both": [both(`basis: "contract"; ${PLAIN}`), true],
  "beside the GDPR, special data, which the GDPR alone asks of": [
    both(`basis: "contract"; ${HEALTH}; special: { condition: "explicit-consent" }`),
    true,
  ],
  "beside the GDPR, special data with nothing said of it": [
    both(`basis: "contract"; ${HEALTH}`),
    UNKNOWN,
  ],
  "beside the GDPR, a ground for the GDPR alone": [
    both(`basis: "contract"; ${PLAIN}`, 'ground: { gdpr: "law" }'),
    true,
  ],
  "beside the GDPR, a decision without a ground, which the GDPR asks for": [
    both(`basis: "contract"; ${PLAIN}`, 'measures: "A person reviews it"'),
    "bounda.personal-data.ts declares an automated decision without its categories, logic, significance, consequences, profiling or ground",
  ],
  "beside the GDPR, a ground given both that one has not": [
    both(`basis: "contract"; ${PLAIN}`, 'ground: { gdpr: "contract"; fadp: "law" }'),
    `${DECISION} gives its ground "law" under fadp, which fadp does not admit`,
  ],
  "what one requires kept and the other ends": [
    both(`basis: { gdpr: "legal-obligation"; fadp: "consent" }; ${PLAIN}`),
    `${CATEGORY} must be kept under gdpr, while under fadp it is on consent, which a withdrawal ends: declare two categories`,
  ],
  "legal claims the GDPR keeps by its condition": [
    both(`basis: "contract"; ${HEALTH}; ${CLAIMS}; ${ON_CLAIMS}`),
    true,
  ],
  "legal claims the GDPR requires kept": [
    both(`basis: { gdpr: "legal-obligation" }; ${PLAIN}; ${ON_CLAIMS}`),
    true,
  ],
  "legal claims the GDPR does not keep": [
    both(`basis: "contract"; ${PLAIN}; ${ON_CLAIMS}`),
    unkept("gdpr does"),
  ],
  "legal claims given both": [
    both(`basis: "contract"; ${HEALTH}; ${CLAIMS}; erasureExemption: "legal-claims"`),
    `${CATEGORY} gives its erasureExemption "legal-claims" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, fadp: … }, where a law without the word may be left out`,
  ],
  "legal claims given the GDPR, which has not the word": [
    both(
      `basis: "contract"; ${HEALTH}; ${CLAIMS}; erasureExemption: { gdpr: "legal-claims"; fadp: "legal-claims" }`,
    ),
    `${CATEGORY} gives its erasureExemption "legal-claims" under gdpr, which gdpr does not admit`,
  ],
  "research, which the GDPR has a word for, given fadp alone": [
    both(
      `basis: "contract"; ${PLAIN}; processedFor: ["statistics"]; erasureExemption: { fadp: "archiving-research-or-statistics" }`,
    ),
    `${CATEGORY} gives its erasureExemption under fadp and leaves gdpr unanswered: add gdpr`,
  ],
  "a public interest, beside a public task of the GDPR": [
    both(
      `basis: { gdpr: "public-task" }; ${HEALTH}; special: { gdpr: { condition: "substantial-public-interest" } }; ${IN_PUBLIC_INTEREST}`,
    ),
    true,
  ],
  "a public interest, beside special data the GDPR keeps for public health": [
    both(
      `basis: "contract"; ${HEALTH}; special: { gdpr: { condition: "public-health" } }; ${IN_PUBLIC_INTEREST}`,
    ),
    true,
  ],
  "a public interest, beside care the GDPR keeps on a claim": [
    both(
      `basis: "contract"; ${HEALTH}; ${CARE}; erasureExemption: { gdpr: "public-health"; fadp: "public-interest" }`,
    ),
    true,
  ],
  "a public interest, beside care the GDPR does not keep": [
    both(`basis: "contract"; ${HEALTH}; ${CARE}; ${IN_PUBLIC_INTEREST}`),
    unkept("gdpr does"),
  ],
  "under three laws, a public interest beside the public task of the other two": [
    three(
      `basis: { gdpr: "public-task"; "uk-gdpr": "public-task" }; ${PLAIN}; ${IN_PUBLIC_INTEREST}`,
    ),
    true,
  ],
  "an exemption given the GDPR alone": [
    both(
      `basis: "contract"; ${PLAIN}; processedFor: ["statistics"]; erasureExemption: { gdpr: "archiving-research-or-statistics" }`,
    ),
    `${CATEGORY} gives its erasureExemption under gdpr and leaves fadp unanswered: add fadp`,
  ],
  "under three laws, legal claims the other two keep by their condition": [
    three(`basis: "contract"; ${HEALTH}; ${CLAIMS}; ${ON_CLAIMS}`),
    true,
  ],
  "under three laws, criminal data on legal claims, which the UK GDPR alone keeps": [
    three(
      `basis: "contract"; ${RECORDS}; criminal: { gdpr: { authority: "law" }; "uk-gdpr": { authority: "legal-claims" } }; ${ON_CLAIMS}`,
    ),
    unkept("gdpr does"),
  ],
  "under three laws, legal claims neither of the others keeps": [
    three(`basis: "contract"; ${PLAIN}; ${ON_CLAIMS}`),
    unkept("gdpr and uk-gdpr do"),
  ],
};

// What the compiler says where a declaration is written, a category a line.
const COMMAS = (text: string) => text.replaceAll(";", ",");
const WRITTEN = {
  claimed: `{ basis: "contract", ${COMMAS(HEALTH)}, ${CLAIMS}, ${ON_CLAIMS} }`,
  archive: `{ basis: "contract", ${COMMAS(HEALTH)}, ${CLAIMS}, erasureExemption: { fadp: "archiving-research-or-statistics" } }`,
  alone: `{ basis: "contract", ${COMMAS(HEALTH)}, ${CLAIMS}, erasureExemption: "legal-claims" }`,
} as const;

const GENERATED = `
import type * as core from "@bounda-dev/core";
export declare namespace PersonalData {
  type Categories = core.PersonalDataCategoriesOf<typeof import("./declared.ts")>;
}
`;

const ALONE = `
import type { PersonalDataCategoriesOf } from "@bounda-dev/core";
export const laws = ["fadp"] as const;
export const categories = {
  plain: { ${COMMAS(HEALTH)} },
  special: { ${COMMAS(HEALTH)}, ${CLAIMS} },
} satisfies PersonalDataCategoriesOf<typeof import("./alone.ts")>;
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
    'export const laws = ["gdpr", "fadp"] as const;',
    "export const categories = {",
    ...Object.entries(WRITTEN).map(([name, category]) => `  ${name}: ${category},`),
    "} satisfies PersonalData.Categories;",
  ],
  "alone.ts": ALONE.trim().split("\n"),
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
  directory = await mkdtemp(join(tmpdir(), "bounda-fadp-errors-"));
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

describe("what the generated check says of a declaration under the FADP", () => {
  it.each(names)("%s", (name) => {
    const expected = CASES[name]?.[1];
    expect(said.get(`checked.ts ${names.indexOf(name) + 3}`)).toBe(
      expected === true
        ? undefined
        : `Type '${JSON.stringify(expected).replace('..."', "...")}' does not satisfy the constraint 'true'.`,
    );
  });
});

describe("what the compiler says of a declaration under the FADP where it is written", () => {
  it("lets the GDPR be left out of legal claims alone, and says so where they are given both", () => {
    expect([...said].filter(([at]) => at.startsWith("declared.ts"))).toEqual([
      ["declared.ts 5", expect.stringContaining("Property 'gdpr' is missing")],
      [
        "declared.ts 6",
        expect.stringContaining(
          "a category's erasureExemption rests on a rule or a contract of one law: give one per law, { gdpr: …, fadp: … }, where a law without the word may be left out",
        ),
      ],
    ]);
  });

  it("asks nothing of sensitive data under it alone, and refuses the GDPR's special", () => {
    expect([...said].filter(([at]) => at.startsWith("alone.ts"))).toEqual([
      ["alone.ts 5", expect.stringContaining("no law the app is under has a special of its own")],
    ]);
  });
});
