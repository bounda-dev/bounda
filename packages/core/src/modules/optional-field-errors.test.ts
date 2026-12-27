import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const module = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

interface InventedLaw {
  readonly vocabulary: string;
  readonly reading: string;
}

// Laws Bounda does not admit: two that let a declaration leave out a category's basis and a
// decision's ground, one that has no notion of either, one that asks for a condition on more
// kinds of data than the GDPR and for no basis beside it, which it keeps and ends a category by, one
// that does so on kinds of its own, and one that reads a basis under its own name alone and asks for
// none.
const INVENTED = {
  lax: {
    vocabulary: `
    readonly lax: {
      readonly basis: "consent" | "contract" | "legal-obligation";
      readonly ground: "contract" | "explicit-consent";
      readonly optional: "basis" | "ground";
      readonly norms: { readonly basis: "legal-obligation" };
    };`,
    reading: `
    readonly lax: {
      readonly requires: Category extends { readonly basis: "legal-obligation" } ? true : false;
      readonly ends: Category extends { readonly basis: "consent" } ? "it is on consent" : never;
      // Of a category that gives the law no basis alone, so that a test sees what it is given.
      readonly weighs: Category extends { readonly basis: {} } ? false : true;
      readonly keeps: false;
    };`,
  },
  loose: {
    vocabulary: `
    readonly loose: {
      readonly basis: "consent" | "contract";
      readonly ground: "contract";
      readonly optional: "basis" | "ground";
    };`,
    reading: `
    readonly loose: { readonly requires: false; readonly ends: never; readonly weighs: false; readonly keeps: false };`,
  },
  silent: {
    vocabulary: `
    readonly silent: { readonly kind: "processor" };`,
    reading: `
    readonly silent: { readonly requires: false; readonly ends: never; readonly weighs: false; readonly keeps: false };`,
  },
  narrow: {
    vocabulary: `
    readonly narrow: {
      readonly basis: "consent" | "contract";
      readonly special: { readonly condition: "explicit-consent" };
      readonly specialKinds: "health" | "neural";
      readonly conditionForBasis: true;
    };`,
    reading: `
    readonly narrow: { readonly requires: false; readonly ends: never; readonly weighs: false; readonly keeps: false };`,
  },
  own: {
    vocabulary: `
    readonly own: {
      readonly basis: "consent" | "contract" | "legal-obligation";
      readonly special: {
        readonly condition: "explicit-consent" | "legal-claims" | "legal-obligation";
      };
      readonly specialKinds:
        | LawVocabularies["gdpr"]["specialKinds"]
        | "biometric-not-identifying";
      readonly conditionForBasis: true;
      readonly norms: {
        readonly basis: "legal-obligation";
        readonly special: { readonly condition: "legal-obligation" };
      };
    };`,
    reading: `
    readonly own: {
      readonly requires: Category extends
        | { readonly basis: "legal-obligation" }
        | { readonly special: { readonly condition: "legal-obligation" } }
        ? true
        : false;
      readonly ends: Category extends { readonly special: { readonly condition: infer Condition } }
        ? Condition extends "explicit-consent" ? "it is on explicit-consent" : never
        : Category extends { readonly basis: "consent" } ? "it is on consent" : never;
      // Of a category that gives the law no basis, so that a test sees what it is given.
      readonly weighs: Category extends { readonly basis: {} } ? false : true;
      readonly keeps: false;
    };`,
  },
  terse: {
    vocabulary: `
    readonly terse: {
      readonly basis: "legal-obligation" | "consent";
      readonly optional: "basis";
      readonly ownName: "basis";
      readonly norms: { readonly basis: "legal-obligation" };
    };`,
    reading: `
    readonly terse: {
      readonly requires: Category extends { readonly basis: "legal-obligation" } ? true : false;
      readonly ends: Category extends { readonly basis: "consent" } ? "it is on consent" : never;
      // Of a category that gives the law no basis, so that a test sees what it is given.
      readonly weighs: Category extends { readonly basis: {} } ? false : true;
      readonly keeps: false;
    };`,
  },
} as const satisfies Readonly<Record<string, InventedLaw>>;

const declaring = (laws: readonly (keyof typeof INVENTED)[]): readonly string[] =>
  `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {${laws.map((law) => INVENTED[law].vocabulary).join("")}
  }
}
declare module "@bounda-dev/core" {
  interface LawReadings<Category> {${laws.map((law) => INVENTED[law].reading).join("")}
  }
}
`
    .trim()
    .split("\n");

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

const HOLDING = (kinds: string): string =>
  SAID.replace('holds: ["identifiers"]', `holds: [${kinds}]`);
const HEALTH = HOLDING('"health"');
const AGE = HOLDING('"biometric-not-identifying"');
const RECORDS = HOLDING('"criminal-records"');
const EACH_CONDITION =
  'special: { gdpr: { condition: "made-public" }, own: { condition: "legal-claims" } }';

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
  conditions: {
    laws: ["gdpr", "own"],
    categories: {
      shared: GIVEN.shared,
      ordinaryRule: `{ basis: { gdpr: "legal-obligation" }, ${SAID} }`,
      health: `{ basis: "contract", ${EACH_CONDITION}, ${HEALTH} }`,
      healthOnRule: `{ basis: { gdpr: "legal-obligation" }, ${EACH_CONDITION}, ${HEALTH} }`,
      healthOnWordOfOne: `{ basis: "vital-interests", ${EACH_CONDITION}, ${HEALTH} }`,
      healthBasisNamed: `{ basis: { gdpr: "contract", own: "contract" }, ${EACH_CONDITION}, ${HEALTH} }`,
      healthBasisRest: `{ basis: { gdpr: "contract", otherwise: "contract" }, ${EACH_CONDITION}, ${HEALTH} }`,
      healthBaseless: `{ ${EACH_CONDITION}, ${HEALTH} }`,
      healthUnanswered: `{ basis: "contract", special: { own: { condition: "legal-claims" } }, ${HEALTH} }`,
      healthOwnUnanswered: `{ basis: "contract", special: { gdpr: { condition: "made-public" } }, ${HEALTH} }`,
      age: `{ basis: "contract", special: { own: { condition: "legal-claims" } }, ${AGE} }`,
      ageAlone: `{ basis: "contract", special: { condition: "legal-claims" }, ${AGE} }`,
      ageOnRule: `{ basis: "contract", special: { own: { condition: "legal-obligation" } }, ${AGE} }`,
      ageUnconditioned: `{ basis: "contract", ${AGE} }`,
      ageAndHealth: `{ basis: "contract", ${EACH_CONDITION}, ${HOLDING('"biometric-not-identifying", "health"')} }`,
      records: `{ basis: "contract", criminal: { gdpr: { authority: "law" } }, ${RECORDS} }`,
      recordsUnauthorised: `{ basis: "contract", ${RECORDS} }`,
      recordsAndAge: `{ basis: "contract", criminal: { gdpr: { authority: "law" } }, special: { own: { condition: "legal-claims" } }, ${HOLDING('"criminal-records", "biometric-not-identifying"')} }`,
    },
    decisions: {},
  },
  conditionAlone: {
    laws: ["own"],
    categories: {
      shared: GIVEN.shared,
      left: GIVEN.left,
      health: `{ special: { condition: "legal-obligation" }, ${HEALTH} }`,
      healthOnBasis: `{ basis: "contract", special: { condition: "legal-claims" }, ${HEALTH} }`,
      healthUnconditioned: `{ ${HEALTH} }`,
      records: `{ basis: "contract", ${RECORDS} }`,
    },
    decisions: {},
  },
  conditionOfThree: {
    laws: ["gdpr", "lax", "own"],
    categories: {
      rest: `{ basis: { gdpr: "legal-obligation", otherwise: "contract" }, ${EACH_CONDITION}, ${HEALTH} }`,
      unnamed: `{ basis: { gdpr: "legal-obligation" }, ${EACH_CONDITION}, ${HEALTH} }`,
      ageBaseless: `{ special: { own: { condition: "legal-claims" } }, ${AGE} }`,
    },
    decisions: {},
  },
  conditionOrNone: {
    laws: ["lax", "own"],
    categories: {
      health: `{ special: { condition: "legal-claims" }, ${HEALTH} }`,
      healthOnBasis: `{ basis: "contract", special: { condition: "legal-claims" }, ${HEALTH} }`,
      ordinary: GIVEN.left,
    },
    decisions: {},
  },
};

// Under a law that reads a basis under its own name alone, beside one law, two, one whose condition
// stands in for a basis, and none.
const NAMED_PROJECTS: Readonly<Record<string, Project>> = {
  namedOfTwo: {
    laws: ["gdpr", "terse"],
    categories: {
      shared: GIVEN.shared,
      ownWord: `{ basis: "consent", ${SAID} }`,
      unnamed: `{ basis: { gdpr: "legal-obligation" }, ${SAID} }`,
      named: `{ basis: { gdpr: "legal-obligation", terse: "legal-obligation" }, ${SAID} }`,
      rest: `{ basis: { terse: "legal-obligation", otherwise: "contract" }, ${SAID} }`,
      left: GIVEN.left,
      ruleAlone: `{ basis: "legal-obligation", ${SAID} }`,
      notItsWord: `{ basis: { gdpr: "contract", terse: "contract" }, ${SAID} }`,
      asked: `{ basis: { terse: "legal-obligation" }, ${SAID} }`,
      restForNone: `{ basis: { gdpr: "contract", otherwise: "contract" }, ${SAID} }`,
      restAlone: `{ basis: { otherwise: "contract" }, ${SAID} }`,
    },
    decisions: {},
  },
  namedOfThree: {
    laws: ["gdpr", "fadp", "terse"],
    categories: {
      shared: GIVEN.shared,
      rest: `{ basis: { gdpr: "legal-obligation", otherwise: "contract" }, ${SAID} }`,
      restBesideIt: `{ basis: { gdpr: "consent", terse: "legal-obligation", otherwise: "contract" }, ${SAID} }`,
      restOfBoth: `{ basis: { terse: "legal-obligation", otherwise: "contract" }, ${SAID} }`,
      restNotItsWord: `{ basis: { gdpr: "consent", terse: "contract", otherwise: "contract" }, ${SAID} }`,
    },
    decisions: {},
  },
  namedBesideACondition: {
    laws: ["own", "terse"],
    categories: {
      shared: GIVEN.shared,
      health: `{ special: { condition: "legal-claims" }, ${HEALTH} }`,
      healthNamed: `{ basis: { terse: "legal-obligation" }, special: { condition: "legal-claims" }, ${HEALTH} }`,
      healthOnBasis: `{ basis: "consent", special: { condition: "legal-claims" }, ${HEALTH} }`,
    },
    decisions: {},
  },
  namedAlone: {
    laws: ["terse"],
    categories: {
      left: GIVEN.left,
      ruled: `{ basis: "legal-obligation", ${SAID} }`,
      notItsWord: GIVEN.shared,
    },
    decisions: {},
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

// The same of categories that hold what a law asks a condition for.
const holding = (laws: readonly string[], kinds: string, given: string): string =>
  `{ readonly laws: ${JSON.stringify(laws)}; readonly categories: { shared: { ${given}; ${HOLDING(kinds).replaceAll(", ", "; ")} } }; readonly automatedDecisions: {} }`;
const CONDITIONS = ["gdpr", "own"];
const EACH = EACH_CONDITION.replaceAll(", ", "; ");
const OWN_CONDITION = 'special: { own: { condition: "legal-claims" } }';
const NOT_IDENTIFYING = '"biometric-not-identifying"';
const HELD = {
  health: holding(CONDITIONS, '"health"', `basis: "contract"; ${EACH}`),
  age: holding(CONDITIONS, NOT_IDENTIFYING, `basis: "contract"; ${OWN_CONDITION}`),
  ageAlone: holding(
    CONDITIONS,
    NOT_IDENTIFYING,
    'basis: "contract"; special: { condition: "legal-claims" }',
  ),
  underOne: holding(["own"], '"health"', 'special: { condition: "legal-claims" }'),
  // A basis alone is not read under the law whose condition stands in for it.
  consentUnread: holding(
    CONDITIONS,
    '"health"',
    'basis: "consent"; special: { gdpr: { condition: "made-public" }; own: { condition: "legal-claims" } }',
  ),
  basisNamed: holding(
    CONDITIONS,
    '"health"',
    `basis: { gdpr: "contract"; own: "contract" }; ${EACH}`,
  ),
  basisNamedAlone: holding(CONDITIONS, '"health"', `basis: { own: "contract" }; ${EACH}`),
  basisRest: holding(
    CONDITIONS,
    '"health"',
    `basis: { gdpr: "contract"; otherwise: "contract" }; ${EACH}`,
  ),
  basisUnderOne: holding(
    ["own"],
    '"health"',
    'basis: "contract"; special: { condition: "legal-claims" }',
  ),
  basisOrdinary: holding(CONDITIONS, '"identifiers"', 'basis: { gdpr: "contract" }'),
  basisLeft: holding(["own", "narrow"], '"neural"', 'special: { condition: "explicit-consent" }'),
  basisLeftUnderOne: holding(["own"], '"identifiers"', 'special: { condition: "legal-claims" }'),
  basisLeftToBoth: holding(
    ["own", "narrow"],
    '"health"',
    'special: { condition: "explicit-consent" }',
  ),
  conditionNamed: holding(CONDITIONS, NOT_IDENTIFYING, `basis: "contract"; ${EACH}`),
  conditionWithout: holding(
    ["gdpr", "own", "silent"],
    NOT_IDENTIFYING,
    'basis: "contract"; special: { own: { condition: "legal-claims" }; silent: { condition: "legal-claims" } }',
  ),
  conditionUnanswered: holding(CONDITIONS, '"health"', `basis: "contract"; ${OWN_CONDITION}`),
  conditionOnRule: holding(
    CONDITIONS,
    NOT_IDENTIFYING,
    'basis: "contract"; special: { condition: "legal-obligation" }',
  ),
  requiredByCondition: holding(
    CONDITIONS,
    NOT_IDENTIFYING,
    'basis: "consent"; special: { own: { condition: "legal-obligation" } }',
  ),
  endedByCondition: holding(
    CONDITIONS,
    NOT_IDENTIFYING,
    'basis: { gdpr: "legal-obligation" }; special: { own: { condition: "explicit-consent" } }',
  ),
} as const;
const HELD_COMPILING = [
  "basisLeftToBoth",
  "health",
  "age",
  "ageAlone",
  "underOne",
  "consentUnread",
];

const NAMED = ["gdpr", "terse"];
const OWN_AND_NAMED = ["own", "terse"];
const CHECKED_NAMED = {
  alone: checked(NAMED, '"contract"'),
  // Read by the GDPR alone, or the two would contradict each other.
  consentUnread: checked(NAMED, '"consent"'),
  unnamed: checked(NAMED, '{ gdpr: "legal-obligation" }'),
  rest: checked(NAMED, '{ terse: "legal-obligation"; otherwise: "contract" }'),
  restOfThree: checked(["gdpr", "fadp", "terse"], '{ gdpr: "consent"; otherwise: "contract" }'),
  oneLaw: checked(["terse"], '"legal-obligation"'),
  ruleAlone: checked(NAMED, '"legal-obligation"'),
  notAdmittedAlone: checked(["gdpr", "fadp", "terse"], '"public-interest"'),
  asked: checked(NAMED, '{ terse: "legal-obligation" }'),
  notAdmitted: checked(NAMED, '{ gdpr: "contract"; terse: "contract" }'),
  restForNone: checked(NAMED, '{ gdpr: "contract"; otherwise: "contract" }'),
  restAlone: checked(NAMED, '{ otherwise: "contract" }'),
  contradicted: checked(NAMED, '{ terse: "legal-obligation"; otherwise: "consent" }'),
  readByNone: holding(
    OWN_AND_NAMED,
    '"health"',
    'basis: "consent"; special: { condition: "legal-claims" }',
  ),
} as const;
const NAMED_COMPILING = ["alone", "consentUnread", "unnamed", "rest", "restOfThree", "oneLaw"];
const NAMED_WEIGHED = `{ readonly laws: ["gdpr", "terse"]; readonly categories: { alone: { basis: "contract"; ${ORDERS} }; unnamed: { basis: { gdpr: "contract" }; ${ORDERS} }; named: { basis: { gdpr: "contract"; terse: "consent" }; ${ORDERS} } } }`;

const CHECKING = [
  'import type { DeclaresPersonalData, ObjectionPendingCategoriesOf } from "@bounda-dev/core";',
  "type Expect<Check extends true> = Check;",
  "type Same<Names, Expected> = [Names] extends [Expected] ? ([Expected] extends [Names] ? true : false) : false;",
];
const checkedLines = (declarations: Readonly<Record<string, string>>): readonly string[] =>
  Object.entries(declarations).map(
    ([name, declaration]) => `export type ${name} = Expect<DeclaresPersonalData<${declaration}>>;`,
  );

const FILES: Readonly<Record<string, readonly string[]>> = {
  ...Object.fromEntries(
    Object.entries({ ...PROJECTS, ...NAMED_PROJECTS }).map(([name, project]) => [
      `${name}.ts`,
      linesOf(name, project),
    ]),
  ),
  "checked.ts": [
    ...CHECKING,
    ...checkedLines(CHECKED),
    `export type weighed = Expect<Same<ObjectionPendingCategoriesOf<${WEIGHED}>, "unnamed">>;`,
  ],
  "named.ts": [
    ...CHECKING,
    ...checkedLines(CHECKED_NAMED),
    `export type weighed = Expect<Same<ObjectionPendingCategoriesOf<${NAMED_WEIGHED}>, "alone" | "unnamed">>;`,
  ],
  "held.ts": [
    ...CHECKING,
    ...checkedLines(HELD),
    `export type weighed = Expect<Same<ObjectionPendingCategoriesOf<${HELD.health}>, "shared">>;`,
  ],
};

// Each compilation declares only the invented laws its files name: `PersonalDataLaws` spells out
// every order of every set of laws, and with all of them at once the compiler runs out of memory.
const COMPILATIONS = {
  "leaving-out": {
    laws: ["lax", "loose", "silent"],
    files: ["both.ts", "one.ts", "lenient.ts", "british.ts", "silent.ts", "checked.ts"],
  },
  "beside-a-condition": {
    laws: ["lax", "own"],
    files: ["conditions.ts", "conditionAlone.ts", "conditionOfThree.ts", "conditionOrNone.ts"],
  },
  "by-name": {
    laws: ["terse", "own"],
    files: [
      "namedOfTwo.ts",
      "namedOfThree.ts",
      "namedBesideACondition.ts",
      "namedAlone.ts",
      "named.ts",
    ],
  },
  "by-condition": { laws: ["own", "narrow", "silent"], files: ["held.ts"] },
} as const;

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
  const outputs = await Promise.all(
    Object.entries(COMPILATIONS).map(async ([name, { laws, files }]) => {
      const project = join(directory, `tsconfig.${name}.json`);
      await writeFile(join(directory, `laws.${name}.ts`), declaring(laws).join("\n"));
      await writeFile(
        project,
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
          include: [`laws.${name}.ts`, ...files],
        }),
      );
      return compile(project);
    }),
  );
  // Each error starts with where it is, the lines that go deeper indented under it.
  for (const error of outputs.flatMap((output) => output.trim().split(/\r?\n(?! )/))) {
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
    expect([...errors.keys()].filter((key) => key.startsWith("laws."))).toEqual([]);
  });
});

describe("a category's basis and condition, asked by what it holds, where it is declared", () => {
  it("asks each law for its condition on its own kinds, and for no basis where that stands in", () => {
    expect([...refusedIn("conditions.ts")].sort()).toEqual([
      "ageUnconditioned",
      "healthBaseless",
      "healthBasisNamed",
      "healthBasisRest",
      "healthOwnUnanswered",
      "healthUnanswered",
      "ordinaryRule",
      "recordsUnauthorised",
    ]);
  });

  it("takes no basis where every law reads the condition instead, and one no law needs", () => {
    expect([...refusedIn("conditionAlone.ts")].sort()).toEqual([
      "healthOnBasis",
      "healthUnconditioned",
      "left",
    ]);
    expect(refusedIn("conditionOfThree.ts")).toEqual(["ageBaseless"]);
    expect(refusedIn("conditionOrNone.ts")).toEqual(["ordinary"]);
  });

  it("says what is missing, and why there is no basis to give", () => {
    expect(errors.get("conditions.ts ageUnconditioned")).toEqual([
      expect.stringMatching(/^Property 'special' is missing in type /),
    ]);
    expect(errors.get("conditions.ts recordsUnauthorised")).toEqual([
      expect.stringMatching(/^Property 'criminal' is missing in type /),
    ]);
    expect(errors.get("conditions.ts healthUnanswered")).toEqual([
      expect.stringMatching(/^Property 'gdpr' is missing in type /),
    ]);
    expect(errors.get("conditions.ts healthOwnUnanswered")).toEqual([
      expect.stringMatching(/^Property 'own' is missing in type /),
    ]);
    expect(errors.get("conditions.ts healthBaseless")).toEqual([
      expect.stringMatching(/^Property 'basis' is missing in type /),
    ]);
    expect(errors.get("conditionAlone.ts healthOnBasis")).toEqual([
      expect.stringContaining("none: the condition in special stands in for it"),
    ]);
  });
});

describe("what .bounda/types.ts says of a basis and a condition asked by what is held", () => {
  const AT = 'bounda.personal-data.ts: category "shared"';

  it.each([
    [
      "a basis under the law that reads its condition instead",
      "basisNamed",
      `${AT} gives its basis for own, which reads the condition in special in its place: leave own out`,
    ],
    [
      "such a basis under that law alone",
      "basisNamedAlone",
      `${AT} gives its basis for own, which reads the condition in special in its place: leave own out`,
    ],
    [
      "an otherwise that would answer for that law alone",
      "basisRest",
      `${AT} gives otherwise for its basis, while it names every law that has one: leave otherwise out`,
    ],
    [
      "a basis in an app under that law alone",
      "basisUnderOne",
      `${AT} gives its basis, which no law the app is under reads beside the condition in special: leave basis out`,
    ],
    [
      "a basis that law asks for of ordinary data",
      "basisOrdinary",
      `${AT} gives its basis under gdpr and leaves own unanswered: add own, or otherwise for the laws not named`,
    ],
    [
      "a basis left out where only another law's condition stands in for it",
      "basisLeft",
      `${AT}, under own, must name its basis`,
    ],
    [
      "a basis left out of ordinary data, under one law",
      "basisLeftUnderOne",
      `${AT} must name its basis`,
    ],
    [
      "a condition under a law that asks for none on that kind",
      "conditionNamed",
      `${AT} gives its special for gdpr, which asks for none of what it holds: leave gdpr out`,
    ],
    [
      "a condition under a law that has no notion of one",
      "conditionWithout",
      `${AT} gives its special for silent, which has no special of its own: leave silent out`,
    ],
    [
      "a law that asks for its condition left unanswered",
      "conditionUnanswered",
      `${AT} gives its special under own and leaves gdpr unanswered: add gdpr, or otherwise for the laws not named`,
    ],
    [
      "a condition that rests on a rule of the one law that asks, alone",
      "conditionOnRule",
      `${AT} gives its special "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { own: { … } }`,
    ],
    [
      "a law that requires by its condition what another ends",
      "requiredByCondition",
      `${AT} must be kept under own, while under gdpr it is on consent, which a withdrawal ends: declare two categories`,
    ],
    [
      "a law that ends by its condition what another requires",
      "endedByCondition",
      `${AT} must be kept under gdpr, while under own it is on explicit-consent: declare two categories`,
    ],
  ])("names %s", (_, name, message) => {
    expect(errors.get(`held.ts ${name}`)).toEqual([
      `Type '${JSON.stringify(message)}' does not satisfy the constraint 'true'.`,
    ]);
  });

  it("refuses nothing else, and gives the law no basis it does not read", () => {
    expect([...refusedIn("held.ts")].sort()).toEqual(
      Object.keys(HELD)
        .filter((name) => !HELD_COMPILING.includes(name))
        .sort(),
    );
  });
});

describe("a basis a law reads under its own name alone, where it is declared", () => {
  it("compiles given for the others, alone or by otherwise, and by its name", () => {
    expect([...refusedIn("namedOfTwo.ts")].sort()).toEqual([
      "asked",
      "left",
      "notItsWord",
      "restAlone",
      "restForNone",
      "ruleAlone",
    ]);
    expect(refusedIn("namedOfThree.ts")).toEqual(["restNotItsWord"]);
  });

  it("takes the value alone under that law alone, held to its words", () => {
    expect(refusedIn("namedAlone.ts")).toEqual(["notItsWord"]);
  });

  it("refuses one given alone that no law reads, and says who reads it by name", () => {
    expect(refusedIn("namedBesideACondition.ts")).toEqual(["healthOnBasis"]);
    expect(errors.get("namedBesideACondition.ts healthOnBasis")).toEqual([
      expect.stringContaining(
        "terse reads one under its own name only: give a category's basis per law, { terse: … }, where terse may be left out",
      ),
    ]);
  });

  it("tells that the words given alone are not that law's", () => {
    expect(errors.get("namedOfTwo.ts ruleAlone")).toEqual([
      expect.stringContaining(
        "a category's basis is one of those, which every law but terse admits and none of which rests on a rule or a contract of one law, or one per law: { gdpr: …, terse: … } or { terse: …, otherwise: ",
      ),
    ]);
  });
});

describe("what .bounda/types.ts says of a basis a law reads under its own name alone", () => {
  const AT = 'bounda.personal-data.ts: category "shared"';

  it.each([
    [
      "a word that rests on a rule of one law, alone",
      "ruleAlone",
      `${AT} gives its basis "legal-obligation" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, terse: … }, where terse may be left out`,
    ],
    [
      "a word the laws that read it do not admit, alone",
      "notAdmittedAlone",
      `${AT} gives its basis "public-interest" alone, which gdpr and fadp do not admit: give one per law, { gdpr: …, fadp: …, terse: … } or { terse: …, otherwise: … }, where fadp and terse may be left out`,
    ],
    [
      "the law that asks alone",
      "asked",
      `${AT} gives its basis under terse and leaves gdpr unanswered: add gdpr, or otherwise for the laws not named`,
    ],
    [
      "a word it does not admit under its name",
      "notAdmitted",
      `${AT} gives its basis "contract" under terse, which terse does not admit`,
    ],
    [
      "an otherwise that would answer for it alone",
      "restForNone",
      `${AT} gives otherwise for its basis, which answers for no law left, since terse reads one under its own name only: leave otherwise out`,
    ],
    [
      "an otherwise beside no law",
      "restAlone",
      `${AT} gives otherwise for its basis and names no law: give the value alone if every law but terse admits it, or one per law, { gdpr: …, terse: … }, where terse may be left out`,
    ],
    [
      "what it requires and another ends",
      "contradicted",
      `${AT} must be kept under terse, while under gdpr it is on consent, which a withdrawal ends: declare two categories`,
    ],
    [
      "one given alone that no law reads",
      "readByNone",
      `${AT} gives its basis "consent" alone, while terse reads one under its own name only: give one per law, { terse: … }, where terse may be left out`,
    ],
  ])("names %s", (_, name, message) => {
    expect(errors.get(`named.ts ${name}`)).toEqual([
      `Type '${JSON.stringify(message)}' does not satisfy the constraint 'true'.`,
    ]);
  });

  it("refuses nothing else, and gives the law nothing given for others", () => {
    expect([...refusedIn("named.ts")].sort()).toEqual(
      Object.keys(CHECKED_NAMED)
        .filter((name) => !NAMED_COMPILING.includes(name))
        .sort(),
    );
  });
});
