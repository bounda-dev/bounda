import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const module = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

// Laws Bounda does not admit: two that let a declaration leave out a category's basis and a
// decision's ground, and one that has no notion of either.
const LAWS = `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {
    readonly lax: {
      readonly basis: "consent" | "contract" | "legal-obligation";
      readonly ground: "contract" | "explicit-consent";
      readonly optional: "basis" | "ground";
      readonly norms: { readonly basis: "legal-obligation" };
    };
    readonly loose: {
      readonly basis: "consent" | "contract";
      readonly ground: "contract";
      readonly optional: "basis" | "ground";
    };
    readonly silent: { readonly kind: "processor" };
  }
}
declare module "@bounda-dev/core" {
  interface LawReadings<Category> {
    readonly lax: {
      readonly requires: Category extends { readonly basis: "legal-obligation" } ? true : false;
      readonly ends: Category extends { readonly basis: "consent" } ? "it is on consent" : never;
      // Of a category that gives the law no basis alone, so that a test sees what it is given.
      readonly weighs: Category extends { readonly basis: {} } ? false : true;
      readonly keeps: false;
    };
    readonly loose: { readonly requires: false; readonly ends: never; readonly weighs: false; readonly keeps: false };
    readonly silent: { readonly requires: false; readonly ends: never; readonly weighs: false; readonly keeps: false };
  }
}
`;

const SAID =
  'retention: "1y", purposes: ["Serve them"], sources: ["data-subject"], holds: ["identifiers"]';
const DECIDED =
  'logic: "A score", significance: "Credit", consequences: "None", profiling: true, categories: ["shared"]';

interface Project {
  readonly laws: readonly string[];
  readonly categories: Readonly<Record<string, string>>;
  readonly decisions: Readonly<Record<string, string>>;
}

const GIVEN = {
  shared: `{ basis: "contract", ${SAID} }`,
  left: `{ ${SAID} }`,
};

// A declaration for each list of laws, each category and decision on a line of its own.
const PROJECTS: Readonly<Record<string, Project>> = {
  both: {
    laws: ["gdpr", "lax"],
    categories: {
      ...GIVEN,
      unnamed: `{ basis: { gdpr: "legal-obligation" }, ${SAID} }`,
      named: `{ basis: { gdpr: "legal-obligation", lax: "consent" }, ${SAID} }`,
      rest: `{ basis: { gdpr: "legal-obligation", otherwise: "contract" }, ${SAID} }`,
      restNotAdmitted: `{ basis: { gdpr: "contract", otherwise: "public-task" }, ${SAID} }`,
      asked: `{ basis: { lax: "contract" }, ${SAID} }`,
      alone: `{ basis: "vital-interests", ${SAID} }`,
    },
    decisions: {
      grounded: `{ ${DECIDED}, ground: "contract" }`,
      groundUnnamed: `{ ${DECIDED}, ground: { gdpr: "law" } }`,
      groundAsked: `{ ${DECIDED}, ground: { lax: "contract" } }`,
      groundless: `{ ${DECIDED} }`,
    },
  },
  one: {
    laws: ["lax"],
    categories: { ...GIVEN, unknown: `{ basis: "public-task", ${SAID} }` },
    decisions: {
      grounded: `{ ${DECIDED}, ground: "contract" }`,
      groundless: `{ ${DECIDED} }`,
      unknownGround: `{ ${DECIDED}, ground: "law" }`,
    },
  },
  lenient: {
    laws: ["lax", "loose"],
    categories: { ...GIVEN, one: `{ basis: { loose: "consent" }, ${SAID} }` },
    decisions: {
      groundless: `{ ${DECIDED} }`,
      groundOne: `{ ${DECIDED}, ground: { lax: "explicit-consent" } }`,
    },
  },
  british: {
    laws: ["uk-gdpr", "lax"],
    categories: { shared: GIVEN.shared },
    decisions: {
      groundless: `{ ${DECIDED} }`,
      groundLax: `{ ${DECIDED}, ground: { lax: "explicit-consent" } }`,
    },
  },
  silent: {
    laws: ["silent"],
    categories: { shared: GIVEN.left },
    decisions: { groundless: `{ ${DECIDED} }` },
  },
};

const linesOf = (name: string, { laws, categories, decisions }: Project): readonly string[] => [
  'import type * as core from "@bounda-dev/core";',
  `export const laws = ${JSON.stringify(laws)} as const;`,
  "export const categories = {",
  ...Object.entries(categories).map(([key, value]) => `  ${key}: ${value},`),
  `} as const satisfies core.PersonalDataCategoriesOf<typeof import("./${name}.ts")>;`,
  "export const automatedDecisions = {",
  ...Object.entries(decisions).map(([key, value]) => `  ${key}: ${value},`),
  `} as const satisfies core.AutomatedDecisionsOf<typeof import("./${name}.ts")>;`,
];

const ORDERS = SAID.replaceAll(", ", "; ");
const checked = (laws: readonly string[], basis: string, ground?: string): string => {
  const decided = DECIDED.replaceAll(", ", "; ");
  const decisions =
    ground === undefined
      ? "{}"
      : `{ scoring: { ${decided}${ground === "" ? "" : `; ground: ${ground}`} } }`;
  return `{ readonly laws: ${JSON.stringify(laws)}; readonly categories: { shared: { ${basis === "" ? "" : `basis: ${basis}; `}${ORDERS} } }; readonly automatedDecisions: ${decisions} }`;
};

const BOTH = ["gdpr", "lax"];
const LENIENT = ["lax", "loose"];

// What `.bounda/types.ts` checks of whole declarations, each on a line of its own.
const CHECKED = {
  unnamed: checked(BOTH, '{ gdpr: "legal-obligation" }', '{ gdpr: "law" }'),
  named: checked(BOTH, '{ gdpr: "legal-obligation"; lax: "contract" }'),
  leftUnderOne: checked(["lax"], "", ""),
  leftUnderTwo: checked(LENIENT, "", ""),
  british: checked(["uk-gdpr", "lax"], '"contract"', '{ lax: "explicit-consent" }'),
  left: checked(BOTH, ""),
  groundLeft: checked(BOTH, '"contract"', ""),
  asked: checked(BOTH, '{ lax: "contract" }'),
  groundAsked: checked(BOTH, '"contract"', '{ lax: "contract" }'),
  notAdmitted: checked(BOTH, '{ gdpr: "agreement" }'),
  ruleAlone: checked(BOTH, '"legal-obligation"'),
  notAdmittedAlone: checked(BOTH, '"vital-interests"'),
  ruleOtherwise: checked(BOTH, '{ gdpr: "contract"; otherwise: "legal-obligation" }'),
  restAlone: checked(BOTH, '{ otherwise: "contract" }'),
  unsaid: checked(BOTH, '{ gdpr: "contract"; lax: undefined }'),
  restUnsaid: checked(BOTH, '{ gdpr: "contract"; otherwise: undefined }'),
  restUnsaidOfBoth: checked(["gdpr", ...LENIENT], '{ loose: "contract"; otherwise: undefined }'),
  namesNone: checked(LENIENT, "{}"),
  contradicted: checked(BOTH, '{ gdpr: "legal-obligation"; lax: "consent" }'),
} as const;

const WEIGHED = `{ readonly laws: ["gdpr", "lax"]; readonly categories: { unnamed: { basis: { gdpr: "contract" }; ${ORDERS} }; named: { basis: { gdpr: "contract"; lax: "contract" }; ${ORDERS} }; shared: { basis: "contract"; ${ORDERS} } } }`;

const FILES: Readonly<Record<string, readonly string[]>> = {
  "laws.ts": LAWS.trim().split("\n"),
  ...Object.fromEntries(
    Object.entries(PROJECTS).map(([name, project]) => [`${name}.ts`, linesOf(name, project)]),
  ),
  "checked.ts": [
    'import type { DeclaresPersonalData, ObjectionPendingCategoriesOf } from "@bounda-dev/core";',
    "type Expect<Check extends true> = Check;",
    "type Same<Names, Expected> = [Names] extends [Expected] ? ([Expected] extends [Names] ? true : false) : false;",
    ...Object.entries(CHECKED).map(
      ([name, declaration]) =>
        `export type ${name} = Expect<DeclaresPersonalData<${declaration}>>;`,
    ),
    `export type weighed = Expect<Same<ObjectionPendingCategoriesOf<${WEIGHED}>, "unnamed">>;`,
  ],
};

// What the compiler says of each line, by its file and the name it declares: the deepest line of
// each message.
const errors = new Map<string, readonly string[]>();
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
  directory = await mkdtemp(join(tmpdir(), "bounda-optional-field-"));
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
    // Core's own sources, which the check brings with it, hold no statement of these laws.
    if (/^[^(]+\(\d+,\d+\): error/.test(first) && !first.includes(basename(directory))) continue;
    const [, file = "", row, message = first] =
      /([\w.]+)\((\d+),\d+\): error TS\d+: (.*)$/.exec(first) ?? [];
    const line = FILES[file]?.[Number(row) - 1] ?? "";
    const [, name = first] = /^(?:export type | {2})(\w+)/.exec(line) ?? [];
    const key = `${file} ${name}`;
    errors.set(key, [...(errors.get(key) ?? []), (deeper.at(-1) ?? message).trim()]);
  }
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

const refusedIn = (file: string): readonly string[] =>
  [...errors.keys()]
    .filter((key) => key.startsWith(`${file} `))
    .map((key) => key.split(" ")[1] ?? "");

describe("a field a law lets a declaration leave out, where it is declared", () => {
  it("compiles left out alone, or by not naming the law, and refuses what another law asks", () => {
    expect([...refusedIn("both.ts")].sort()).toEqual([
      "alone",
      "asked",
      "groundAsked",
      "groundless",
      "left",
      "restNotAdmitted",
    ]);
  });

  it("names the law that asks, and tells which may be left out", () => {
    expect(errors.get("both.ts asked")).toEqual([
      expect.stringMatching(/^Property 'gdpr' is missing in type /),
    ]);
    expect(errors.get("both.ts groundAsked")).toEqual([
      expect.stringMatching(/^Property 'gdpr' is missing in type /),
    ]);
    expect(errors.get("both.ts left")).toEqual([
      expect.stringMatching(
        /^Property 'basis' is missing in type .* but required in type 'DeclaredCategoryUnder<readonly \["gdpr", "lax"\]>'\.$/,
      ),
    ]);
    expect(errors.get("both.ts groundless")).toEqual([
      expect.stringMatching(/^Property 'ground' is missing in type /),
    ]);
    expect(errors.get("both.ts alone")).toEqual([
      expect.stringContaining(
        "or one per law: { gdpr: …, lax: … } or { gdpr: …, otherwise: … }, where lax may be left out",
      ),
    ]);
  });

  it("needs none under laws that all let it be, nor under one that has no such notion", () => {
    expect(refusedIn("one.ts")).toEqual(["unknown", "unknownGround"]);
    expect(refusedIn("lenient.ts")).toEqual([]);
    expect(refusedIn("british.ts")).toEqual([]);
    expect(refusedIn("silent.ts")).toEqual([]);
  });
});

describe("what .bounda/types.ts says of a field a law lets a declaration leave out", () => {
  const AT = 'bounda.personal-data.ts: category "shared"';
  const DECISION = 'bounda.personal-data.ts: automated decision "scoring"';
  const ONE_LAW = "which rests on a rule or a contract of one law and answers for no other";

  it.each([
    [
      "the law that asks alone",
      "asked",
      `${AT} gives its basis under lax and leaves gdpr unanswered: add gdpr, or otherwise for the laws not named`,
    ],
    [
      "the law that asks a decision for its ground",
      "groundAsked",
      `${DECISION} gives its ground under lax and leaves gdpr unanswered: add gdpr, or otherwise for the laws not named`,
    ],
    [
      "a word the law named does not admit",
      "notAdmitted",
      `${AT} gives its basis "agreement" under gdpr, which gdpr does not admit`,
    ],
    [
      "a word that rests on a rule of one law, alone",
      "ruleAlone",
      `${AT} gives its basis "legal-obligation" alone, ${ONE_LAW}: give one per law, { gdpr: …, lax: … }, where lax may be left out`,
    ],
    [
      "a word the law does not admit, alone",
      "notAdmittedAlone",
      `${AT} gives its basis "vital-interests" alone, which lax does not admit: give one per law, { gdpr: …, lax: … } or { gdpr: …, otherwise: … }, where lax may be left out`,
    ],
    [
      "such a word under otherwise",
      "ruleOtherwise",
      `${AT} gives otherwise "legal-obligation" for its basis, ${ONE_LAW}: give one per law, { gdpr: …, lax: … }, where lax may be left out`,
    ],
    [
      "an otherwise beside no law",
      "restAlone",
      `${AT} gives otherwise for its basis and names no law: give the value alone if every law admits it, or one per law, { gdpr: …, lax: … }, where lax may be left out`,
    ],
    [
      "undefined under the law's name",
      "unsaid",
      `${AT} gives its basis under lax as undefined: give lax a value, or leave lax out`,
    ],
    [
      "an otherwise that is undefined, for that law alone",
      "restUnsaid",
      `${AT} gives otherwise for its basis as undefined: give otherwise a value, or leave otherwise out`,
    ],
    [
      "an otherwise that is undefined, for one that asks too",
      "restUnsaidOfBoth",
      `${AT} gives otherwise for its basis as undefined, which leaves gdpr unanswered: give otherwise a value`,
    ],
    [
      "one that names no law, though every law lets it be",
      "namesNone",
      `${AT} gives its basis per law and names no law: give one under lax and loose`,
    ],
    [
      "a law that ends what another requires",
      "contradicted",
      `${AT} must be kept under gdpr, while under lax it is on consent: declare two categories`,
    ],
  ])("names %s", (_, name, message) => {
    expect(errors.get(`checked.ts ${name}`)).toEqual([
      `Type '${JSON.stringify(message)}' does not satisfy the constraint 'true'.`,
    ]);
  });

  it("refuses one left out where a law asks, and nothing else", () => {
    expect(errors.get("checked.ts left")).toEqual([
      expect.stringContaining("declares a category without a basis Bounda knows"),
    ]);
    expect(errors.get("checked.ts groundLeft")).toEqual([
      expect.stringContaining("declares an automated decision without its categories"),
    ]);
    // `weighed` among those that compile: a law left out reads no basis, not another law's.
    const compiling = ["unnamed", "named", "leftUnderOne", "leftUnderTwo", "british"];
    expect([...refusedIn("checked.ts")].sort()).toEqual(
      Object.keys(CHECKED)
        .filter((name) => !compiling.includes(name))
        .sort(),
    );
    expect(refusedIn("laws.ts")).toEqual([]);
  });
});
