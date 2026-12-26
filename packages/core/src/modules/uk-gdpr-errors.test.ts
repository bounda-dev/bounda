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

const UK = '"uk-gdpr"';
const BOTH = '"gdpr", "uk-gdpr"';
const uk = (category: string, decision?: string) => declaration(UK, category, decision);
const both = (category: string, decision?: string) => declaration(BOTH, category, decision);

const special = (condition: string) => `special: { condition: "${condition}" }`;
const criminal = (authority: string) => `criminal: { authority: "${authority}" }`;
const SPECIAL_EACH =
  'special: { gdpr: { condition: "explicit-consent" }; "uk-gdpr": { condition: "insurance" } }';

const CATEGORY = 'bounda.personal-data.ts: category "used"';
const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';
const WITHOUT_GROUND =
  "bounda.personal-data.ts declares an automated decision without its categories, logic, significance, consequences, profiling or ground";

// Each declaration, with what `.bounda/types.ts` says of it: `true` for one the law admits.
const CASES: Readonly<Record<string, readonly [declaration: string, says: string | true]>> = {
  "a recognised legitimate interest": [uk(`basis: "recognised-crime"; ${PLAIN}`), true],
  "a condition of Schedule 1": [uk(`basis: "contract"; ${HEALTH}; ${special("insurance")}`), true],
  "an authority of Schedule 1": [uk(`basis: "contract"; ${RECORDS}; ${criminal("consent")}`), true],
  "one value per law where the laws differ": [
    both(`basis: { gdpr: "legal-obligation"; "uk-gdpr": "recognised-crime" }; ${PLAIN}`),
    true,
  ],
  "a condition on data it is not for": [
    uk(`basis: "contract"; ${HEALTH}; ${special("political-parties")}`),
    `${CATEGORY} holds special categories of data that its condition, political-parties, is not for: it is for "political-views" alone (Data Protection Act 2018, schedule 1, paragraph 22)`,
  ],
  "a condition for several kinds, naming each": [
    uk(`basis: "contract"; ${SAID}; holds: ["political-views"]; ${special("insurance")}`),
    `${CATEGORY} holds special categories of data that its condition, insurance, is not for: it is for "ethnicity", "beliefs", "union-membership", "genetic", "health", "health-ids" alone (Data Protection Act 2018, schedule 1, paragraph 20)`,
  ],
  "the same under two laws, naming the law": [
    both(
      `basis: "contract"; ${HEALTH}; special: { gdpr: { condition: "explicit-consent" }; "uk-gdpr": { condition: "senior-diversity" } }`,
    ),
    `${CATEGORY}, under uk-gdpr, holds special categories of data that its condition, senior-diversity, is not for: it is for "ethnicity" alone (Data Protection Act 2018, schedule 1, paragraph 9)`,
  ],
  "a consent to criminal data in a category kept": [
    uk(`basis: "legal-obligation"; ${RECORDS}; ${criminal("consent")}`),
    `${CATEGORY} is kept past a forgetting by an exemption of article 17(3), and cannot rest its criminal data on consent, which a withdrawal ends`,
  ],
  "criminal data on legal claims, which are kept, for direct marketing": [
    uk(
      `basis: "contract"; ${RECORDS}; ${criminal("legal-claims")}; processedFor: ["direct-marketing"]`,
    ),
    "bounda.personal-data.ts declares a category for direct-marketing that an exemption of article 17(3) keeps past a forgetting, while an objection must stop it (article 21(3))",
  ],
  "criminal data on a judicial act, which are not, for direct marketing": [
    uk(
      `basis: "contract"; ${RECORDS}; ${criminal("judicial-acts")}; processedFor: ["direct-marketing"]`,
    ),
    true,
  ],
  "a consent to criminal data where the GDPR requires them kept": [
    both(
      `basis: { gdpr: "legal-obligation"; "uk-gdpr": "contract" }; ${RECORDS}; criminal: { gdpr: { authority: "law" }; "uk-gdpr": { authority: "consent" } }`,
    ),
    `${CATEGORY} must be kept under gdpr, while under uk-gdpr its criminal data rest on consent, which a withdrawal ends: declare two categories`,
  ],
  "criminal data for research without the purpose": [
    uk(`basis: "contract"; ${RECORDS}; ${criminal("archiving-research-or-statistics")}`),
    `${CATEGORY} holds criminal data under archiving-research-or-statistics and must name in processedFor the purpose of article 84B it serves`,
  ],
  "criminal data for research with it": [
    uk(
      `basis: "contract"; ${RECORDS}; ${criminal("archiving-research-or-statistics")}; processedFor: ["statistics"]`,
    ),
    true,
  ],
  "special data for research without the purpose": [
    uk(`basis: "contract"; ${HEALTH}; ${special("archiving-research-or-statistics")}`),
    "bounda.personal-data.ts declares special data on archiving-research-or-statistics without naming in processedFor the purpose of article 84B it serves",
  ],
  "an exemption that does not apply, under two laws": [
    both(
      `basis: "contract"; ${PLAIN}; processedFor: ["direct-marketing"]; erasureExemption: { gdpr: "archiving-research-or-statistics"; "uk-gdpr": "archiving-research-or-statistics" }`,
    ),
    "bounda.personal-data.ts, under gdpr, declares an erasureExemption that does not apply: never on consent, public-health only on special data on health-or-social-care or public-health, archiving-research-or-statistics only for a purpose of article 89(1)",
  ],
  "a legal obligation given to both laws at once": [
    both(`basis: "legal-obligation"; ${PLAIN}`),
    `${CATEGORY} gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, "uk-gdpr": … }`,
  ],
  "a decision on ordinary data without a ground": [
    uk(`basis: "contract"; ${PLAIN}`, 'measures: "A person reviews it"'),
    true,
  ],
  "a decision on ordinary data with one": [
    uk(`basis: "contract"; ${PLAIN}`, 'ground: "contract"'),
    `${DECISION} gives a ground, while it decides on no special categories of data, which alone need one (article 22B): leave ground out`,
  ],
  "a decision on special data without a ground": [
    uk(`basis: "contract"; ${HEALTH}; ${special("insurance")}`, 'measures: "A person reviews it"'),
    `${DECISION} decides on special categories of data and must name its ground (article 22B)`,
  ],
  "a decision needed for a contract on a condition of Part 2": [
    uk(`basis: "contract"; ${HEALTH}; ${special("insurance")}`, 'ground: "contract"'),
    true,
  ],
  "a decision needed for a contract on another condition": [
    uk(`basis: "contract"; ${HEALTH}; ${special("vital-interests")}`, 'ground: "contract"'),
    `${DECISION} is on contract and decides on special categories of data whose condition is not one of substantial public interest (article 22B(3))`,
  ],
  "a decision on explicit consent to all its data": [
    uk(
      `basis: "contract"; ${HEALTH}; ${special("explicit-consent")}`,
      'ground: "explicit-consent"',
    ),
    true,
  ],
  "a decision on explicit consent to other data": [
    uk(`basis: "consent"; ${HEALTH}; ${special("insurance")}`, 'ground: "explicit-consent"'),
    `${DECISION} is on explicit-consent and decides on "used", which the person did not consent to (article 22B(2))`,
  ],
  "a decision on a recognised legitimate interest": [
    uk(`basis: "recognised-crime"; ${PLAIN}`, 'measures: "A person reviews it"'),
    `${DECISION} decides on "used", which is on a recognised legitimate interest: no decision is made by automated means alone on it (article 22B(4))`,
  ],
  "under two laws, a decision on ordinary data with the GDPR's ground": [
    both(`basis: "contract"; ${PLAIN}`, 'ground: "contract"'),
    true,
  ],
  "under two laws, one that rests on a law, under the GDPR's name": [
    both(`basis: "contract"; ${PLAIN}`, 'ground: { gdpr: "law" }'),
    true,
  ],
  "under two laws, one on ordinary data with a ground for the UK GDPR": [
    both(`basis: "contract"; ${PLAIN}`, 'ground: { gdpr: "law"; "uk-gdpr": "contract" }'),
    `${DECISION} gives its ground for uk-gdpr, which asks none of a decision on no special categories of data: leave uk-gdpr out`,
  ],
  "under two laws, one on ordinary data without a ground": [
    both(`basis: "contract"; ${PLAIN}`, 'measures: "A person reviews it"'),
    WITHOUT_GROUND,
  ],
  "under two laws, one on special data that leaves the UK GDPR out": [
    both(
      `basis: "contract"; ${HEALTH}; ${SPECIAL_EACH}`,
      'measures: "A person reviews it"; ground: { gdpr: "explicit-consent" }',
    ),
    `${DECISION} gives its ground under gdpr and leaves uk-gdpr unanswered: add uk-gdpr, or otherwise for the laws not named`,
  ],
  "under two laws, one on special data each law allows on its own": [
    both(
      `basis: "contract"; ${HEALTH}; ${SPECIAL_EACH}`,
      'measures: "A person reviews it"; ground: { gdpr: "explicit-consent"; "uk-gdpr": "contract" }',
    ),
    true,
  ],
  "under two laws, one the UK GDPR refuses, naming the law": [
    both(
      `basis: "contract"; ${HEALTH}; ${SPECIAL_EACH}`,
      'measures: "A person reviews it"; ground: "explicit-consent"',
    ),
    `${DECISION}, under uk-gdpr, is on explicit-consent and decides on "used", which the person did not consent to (article 22B(2))`,
  ],
};

// What the compiler says where a declaration is written, a decision a line.
const DECISIONS = {
  omitted: `{ ${DECIDED.replaceAll(";", ",")} }`,
  misspelled: `{ ${DECIDED.replaceAll(";", ",")}, ground: "contrat" }`,
} as const;

const GENERATED = `
import type * as core from "@bounda-dev/core";
export declare namespace PersonalData {
  type Categories = core.PersonalDataCategoriesOf<typeof import("./declared.ts")>;
  type AutomatedDecisions = core.AutomatedDecisionsOf<typeof import("./declared.ts")>;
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
    'export const laws = ["uk-gdpr"] as const;',
    `export const categories = { used: { basis: "recognised-emergency", ${PLAIN.replaceAll(";", ",")} } } satisfies PersonalData.Categories;`,
    "export const automatedDecisions = {",
    ...Object.entries(DECISIONS).map(([name, decision]) => `  ${name}: ${decision},`),
    "} satisfies PersonalData.AutomatedDecisions;",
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
  directory = await mkdtemp(join(tmpdir(), "bounda-uk-gdpr-errors-"));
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
          "@bounda-dev/core": [source("personal-data.ts")],
        },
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

describe("what the generated check says of a declaration under the UK GDPR", () => {
  it.each(names)("%s", (name) => {
    const expected = CASES[name]?.[1];
    expect(said.get(`checked.ts ${names.indexOf(name) + 3}`)).toBe(
      expected === true
        ? undefined
        : `Type '${JSON.stringify(expected)}' does not satisfy the constraint 'true'.`,
    );
  });
});

describe("what the compiler says of a declaration under the UK GDPR where it is written", () => {
  it("takes a decision without a ground, and refuses a word that is none", () => {
    expect([...said].filter(([at]) => at.startsWith("declared.ts"))).toEqual([
      [
        "declared.ts 6",
        `Type '"contrat"' is not assignable to type 'AutomatedDecisionGround'. Did you mean '"contract"'?`,
      ],
    ]);
  });
});
