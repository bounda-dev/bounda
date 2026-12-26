import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const source = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

// A law Bounda does not admit, which only the second project is under, beside the GDPR: Great
// Britain is its territory, and it takes France and the United States for adequate as a whole,
// Japan for some recipients alone, under a safeguard of its own, and anywhere else one of three,
// one of them the GDPR's too and one for an occasional transfer alone.
const SECOND = `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {
    readonly second: {
      readonly transfer: {
        readonly within: "GB";
        readonly adequate: "FR" | "US";
        readonly partial: { readonly JP: "bridge" };
        readonly safeguard: "treaty" | "standard-contractual-clauses" | "exception";
        readonly occasional: "exception";
      };
    };
  }
}
declare module "@bounda-dev/core" {
  interface LawReadings<Category> {
    readonly second: { readonly requires: false; readonly ends: never; readonly weighs: false };
  }
}
declare module "@bounda-dev/core/register" {
  interface Register {
    readonly laws: ["gdpr", "second"];
  }
}
`;

// A third law beside those two, whose territory is India: there it takes no safeguard.
const THIRD = SECOND.replace(
  "readonly second: {\n      readonly transfer",
  `readonly third: {
      readonly transfer: {
        readonly within: "IN";
        readonly adequate: never;
        readonly partial: {};
        readonly safeguard: "treaty";
        readonly occasional: never;
      };
    };
    readonly second: {
      readonly transfer`,
)
  .replace(
    "readonly second: { readonly requires",
    "readonly third: { readonly requires: false; readonly ends: never; readonly weighs: false };\n    readonly second: { readonly requires",
  )
  .replace('["gdpr", "second"]', '["gdpr", "second", "third"]');

const UNDER_THREE = {
  each: '{ location: "in", safeguard: { gdpr: "certification", second: "treaty" } }',
  otherwise: '{ location: "in", safeguard: { gdpr: "certification", otherwise: "treaty" } }',
  untaken:
    '{ location: "in", safeguard: { gdpr: "certification", second: "treaty", third: "treaty" } }',
  untakenBesideOtherwise:
    '{ location: "in", safeguard: { gdpr: "certification", otherwise: "treaty", third: "treaty" } }',
  unanswered: '{ location: "in", safeguard: { gdpr: "certification" } }',
};

const HEAD = `
import type { AppDataLocationOptions, AppSafeguardIn, AppStoreSafeguard } from "@bounda-dev/core/adapter";
type Options = AppDataLocationOptions;
`;

// A store's options as an adapter takes them, by the case each stands for.
const cases = (declared: Readonly<Record<string, string>>, more = ""): string =>
  [
    HEAD,
    ...Object.entries(declared).map(
      ([name, options]) => `export const ${name} = ${options} satisfies Options;`,
    ),
    more,
  ].join("\n");

const UNDER_ONE = {
  adequate: '{ location: "de", safeguard: "certification" }',
  partial: '{ location: "us", safeguard: "pipeda" }',
  outside: '{ location: "in", safeguard: "pipeda" }',
  derogation: '{ location: "in", safeguard: "derogation" }',
  nowhere: '{ safeguard: "certification" }',
  perLaw: '{ location: "in", safeguard: { gdpr: "certification" } }',
  otherwise: '{ location: "in", safeguard: { otherwise: "certification" } }',
  given: '{ location: "in", safeguard: "certification" }',
  ungiven: '{ location: "in" }',
  unplaced: "{}",
};

const TAKEN = {
  noneTaken: '{ location: "in" }',
  unplaced: "{}",
  everyLaws: '{ location: "in", safeguard: "standard-contractual-clauses" }',
  each: '{ location: "in", safeguard: { gdpr: "certification", second: "treaty" } }',
  otherwise: '{ location: "in", safeguard: { gdpr: "certification", otherwise: "treaty" } }',
  oneTakes: '{ location: "us", safeguard: "data-privacy-framework" }',
  oneTakesNamed: '{ location: "fedramp", safeguard: { gdpr: "data-privacy-framework" } }',
  // France is in the GDPR's territory, and second takes it for adequate.
  noLawTakes: '{ location: "fr" }',
  // Second takes one in Germany, and in the European Union, which is not France alone.
  theOther: '{ location: "de", safeguard: "treaty" }',
  theOthersArea: '{ location: "eu", safeguard: { second: "treaty" } }',
  anywhere: '{ location: "global", safeguard: { gdpr: "certification", second: "treaty" } }',
  partialOfEach: '{ location: "jp", safeguard: { gdpr: "appi", second: "bridge" } }',
};

const REFUSED = {
  whereNoLawTakes: '{ location: "fr", safeguard: "treaty" }',
  oneLawsAlone: '{ location: "in", safeguard: "certification" }',
  unanswered: '{ location: "in", safeguard: { gdpr: "certification" } }',
  occasional: '{ location: "in", safeguard: { gdpr: "certification", second: "exception" } }',
  derogation: '{ location: "in", safeguard: { gdpr: "derogation", second: "treaty" } }',
  untaken: '{ location: "us", safeguard: { gdpr: "certification", second: "treaty" } }',
  notALaw: '{ location: "in", safeguard: { gdpr: "certification", third: "treaty" } }',
  anotherCountrys: '{ location: "jp", safeguard: { gdpr: "pipa", second: "bridge" } }',
  unplaced: '{ safeguard: { gdpr: "certification", second: "treaty" } }',
  namedWhereNoLawTakes: '{ location: "fr", safeguard: { gdpr: "certification" } }',
  empty: '{ location: "in", safeguard: {} }',
  emptyForOne: '{ location: "us", safeguard: {} }',
  emptyUnplaced: "{ safeguard: {} }",
  otherwiseAlone: '{ location: "in", safeguard: { otherwise: "treaty" } }',
  undefinedUnder: '{ location: "in", safeguard: { gdpr: "certification", second: undefined } }',
};

// What takes a store's options in this package, each given one per law, and a word no law has.
const EACH = '{ location: "in", safeguard: { gdpr: "certification", second: "treaty" } }';
const NO_LAWS = '{ location: "in", safeguard: { gdpr: "certification", second: "nope" } }';
const SITE_TYPES = {
  masterKey: "MasterKeyOptions",
  memory: "MemoryOptions",
  store: "StoreDefinitionOptions",
  keyWrapper: "NonNullable<Parameters<typeof defineKeyWrapper>[1]>",
};
const SITES = [
  `import type { defineKeyWrapper } from "${source("../kernel/personal-data/key-wrapper.ts")}";`,
  `import type { MasterKeyOptions } from "${source("../kernel/personal-data/master-key.ts")}";`,
  `import type { StoreDefinitionOptions } from "${source("../kernel/personal-data/tenant-key-source.ts")}";`,
  `import type { MemoryOptions } from "${source("../memory/index.ts")}";`,
  ...Object.entries(SITE_TYPES).flatMap(([name, type]) => [
    `export const ${name} = { from: "KEY", ...${EACH} } satisfies ${type} & { from?: string };`,
    `export const ${name}Control = { from: "KEY", ...${NO_LAWS} } satisfies ${type} & { from?: string };`,
  ]),
].join("\n");

// What a definition carries, and what a store always kept in the same place takes.
const SAME = `
type Same<Left, Right> = [Left] extends [Right] ? ([Right] extends [Left] ? true : false) : false;
type Expect<Check extends true> = Check;
`;

const ALIASES_UNDER_ONE = `${SAME}
import type { DataLocationOptions } from "@bounda-dev/core/adapter";
import type { StoreSafeguard } from "@bounda-dev/core/recipient";
export type options = Expect<Same<AppDataLocationOptions, DataLocationOptions>>;
export type carried = Expect<Same<AppStoreSafeguard, StoreSafeguard>>;
export type inEu = Expect<Same<AppSafeguardIn<"eu">, never>>;
export type inFedramp = Expect<Same<AppSafeguardIn<"fedramp">, "binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | "standard-contractual-clauses">>;
export type anywhere = Expect<Same<AppSafeguardIn<"global">, "binding-corporate-rules" | "certification" | "code-of-conduct" | "standard-contractual-clauses">>;
export type control = Expect<Same<AppSafeguardIn<"global">, StoreSafeguard>>;
`;

const ALIASES_UNDER_TWO = `${SAME}
type Words = "standard-contractual-clauses" | "treaty";
export type inFr = Expect<Same<AppSafeguardIn<"fr">, never>>;
export type inEu = Expect<Same<AppSafeguardIn<"eu">, Words | { readonly second: Words }>>;
export type inFedramp = Expect<Same<AppSafeguardIn<"fedramp">, "binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | "standard-contractual-clauses" | { readonly gdpr: "binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | "standard-contractual-clauses" }>>;
export type carriesAlone = Expect<"standard-contractual-clauses" extends AppStoreSafeguard ? true : false>;
export type carriesEach = Expect<{ readonly gdpr: "certification"; readonly second: "treaty" } extends AppStoreSafeguard ? true : false>;
export type control = Expect<"derogation" extends AppStoreSafeguard ? true : false>;
`;

// What `placementOf` is handed: the options whole, a definition's two, or the two written apart,
// where nothing beside the safeguard says where the store is kept.
const PLACEMENTS = `
import { placementOf, type Placement } from "@bounda-dev/core/adapter";
declare const options: AppDataLocationOptions & { readonly url?: string };
declare const definition: Placement;
export const whole = placementOf(options);
export const carried = placementOf(definition);
export const nothing = placementOf({});
export const placed = placementOf({ location: "in" });
`;
const PLACEMENTS_UNDER_ONE = `${PLACEMENTS}
export const apart = placementOf({ location: "de", safeguard: "certification" });
export const perLawApart = placementOf({ location: "in", safeguard: { gdpr: "certification" } });
export const notOptions = placementOf(42);
`;
const PLACEMENTS_UNDER_TWO = `${PLACEMENTS}
export const alone = placementOf({ location: "in", safeguard: "standard-contractual-clauses" });
export const each = placementOf({ location: "in", safeguard: { gdpr: "certification", second: "treaty" } });
export const noSafeguard = placementOf({ location: "in", safeguard: { gdpr: 42 } });
export const noWord = placementOf({ location: "in", safeguard: { gdpr: "nope", second: "treaty" } });
export const noLocation = placementOf({ safeguard: { gdpr: 42 } });
export const notOptions = placementOf(42);
`;

const PROJECTS = {
  one: { "declared.ts": cases(UNDER_ONE, ALIASES_UNDER_ONE) },
  placedUnderOne: { "declared.ts": `${HEAD}${PLACEMENTS_UNDER_ONE}` },
  placedUnderTwo: { "second.ts": SECOND, "declared.ts": `${HEAD}${PLACEMENTS_UNDER_TWO}` },
  taken: { "second.ts": SECOND, "declared.ts": cases(TAKEN, ALIASES_UNDER_TWO) },
  refused: { "second.ts": SECOND, "declared.ts": cases(REFUSED) },
  sites: { "second.ts": SECOND, "declared.ts": SITES },
  three: { "second.ts": THIRD, "declared.ts": cases(UNDER_THREE) },
} as const;

interface CompileError {
  // The first line of the message, which names the type the value is held to.
  readonly first: string;
  // The deepest one, which says what is wrong with what is declared.
  readonly says: string;
  // Those in between, which say where.
  readonly between: readonly string[];
}

// The errors of each project's `declared.ts`, by the name its line declares.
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
  directory = await mkdtemp(join(tmpdir(), "bounda-store-errors-"));
  await Promise.all(
    Object.entries(PROJECTS).map(async ([project, files]) => {
      const root = join(directory, project);
      await mkdir(root);
      for (const [file, text] of Object.entries(files)) await writeFile(join(root, file), text);
      await writeFile(
        join(root, "tsconfig.json"),
        JSON.stringify({
          extends: join(REPO, "tsconfig.base.json"),
          compilerOptions: {
            isolatedDeclarations: false,
            declaration: false,
            // The sites are imported from their own files, by path.
            rewriteRelativeImportExtensions: false,
            paths: {
              "@bounda-dev/core": [source("../modules/personal-data.ts")],
              "@bounda-dev/core/adapter": [source("adapter-definition.ts")],
              "@bounda-dev/core/recipient": [source("../modules/recipient.ts")],
              "@bounda-dev/core/law": [source("../modules/law.ts")],
              "@bounda-dev/core/register": [source("../register/index.ts")],
            },
          },
          include: Object.keys(files),
        }),
      );
      const lines = (files as Readonly<Record<string, string>>)["declared.ts"]?.split("\n") ?? [];
      const found = new Map<string, readonly CompileError[]>();
      // Each error starts with where it is, the lines that go deeper indented under it.
      for (const error of (await compile(join(root, "tsconfig.json"))).trim().split(/\r?\n(?! )/)) {
        const [first = "", ...deeper] = error.split(/\r?\n/);
        // Core's own sources, which the check brings with it, hold no statement of the second law.
        if (/^[^(]+\(\d+,\d+\): error/.test(first) && !first.includes(basename(directory))) {
          continue;
        }
        const [, row, message = first] =
          /declared\.ts\((\d+),\d+\): error TS\d+: (.*)$/.exec(first) ?? [];
        const [, name = first] =
          /^export (?:const|type) (\w+)/.exec(lines[Number(row) - 1] ?? "") ?? [];
        found.set(name, [
          ...(found.get(name) ?? []),
          {
            first: message,
            says: (deeper.at(-1) ?? message).trim(),
            between: deeper.slice(0, -1).map((line) => line.trim()),
          },
        ]);
      }
      errors.set(project, found);
    }),
  );
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

const refused = (project: keyof typeof PROJECTS): readonly string[] =>
  [...(errors.get(project)?.keys() ?? [])].sort();

const said = (project: keyof typeof PROJECTS, name: string): readonly string[] | undefined =>
  errors
    .get(project)
    ?.get(name)
    ?.map(({ says }) => says);

const lines = (project: keyof typeof PROJECTS, name: string): readonly string[] =>
  errors
    .get(project)
    ?.get(name)
    ?.flatMap(({ between }) => between) ?? [];

describe("what the compiler says of a store's options under the GDPR alone", () => {
  it.each([
    [
      "a safeguard where a decision covers the country whole, or in the European Economic Area",
      "adequate",
      "Type '\"certification\"' is not assignable to type '\"none: an adequacy decision covers the whole country, or it is in the European Economic Area\"'.",
    ],
    [
      "the safeguard of another country's decision",
      "partial",
      'Type \'"pipeda"\' is not assignable to type \'"binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | "standard-contractual-clauses" | undefined\'.',
    ],
    [
      "one where no decision covers the country",
      "outside",
      'Type \'"pipeda"\' is not assignable to type \'"binding-corporate-rules" | "certification" | "code-of-conduct" | "standard-contractual-clauses" | undefined\'.',
    ],
  ])("is, of %s, what it said before laws", (_, name, declared) => {
    expect(said("one", name)).toEqual([declared]);
    expect(errors.get("one")?.get(name)?.[0]?.first).toMatch(
      /does not satisfy the expected type 'DataLocationOptions'\.$/,
    );
  });

  it("refuses a derogation, a safeguard without a location and one per law", () => {
    expect(refused("one")).toEqual([
      "adequate",
      "control",
      "derogation",
      "nowhere",
      "otherwise",
      "outside",
      "partial",
      "perLaw",
    ]);
    for (const name of ["perLaw", "otherwise"]) {
      expect(said("one", name)?.[0]).toMatch(
        /^Type '\{ (gdpr|otherwise): string; \}' is not assignable to type '"appi" \| /,
      );
    }
  });
});

describe("what the compiler says of a store's options under two laws", () => {
  it("takes one alone, one per law or none, by what each law takes where the store is kept", () => {
    // The control: a derogation is no safeguard of a store, whatever the law.
    expect(refused("taken")).toEqual(["control"]);
  });

  const BOTH = '"safeguard of a store kept where gdpr takes a safeguard, second takes a safeguard"';

  it.each([
    [
      "a safeguard where no law takes one",
      "whereNoLawTakes",
      "Type '\"treaty\"' is not assignable to type '\"none: no law the app is under takes one for a store kept there\"'.",
    ],
    [
      "a word alone that one law does not admit, and says what to write",
      "oneLawsAlone",
      `Type '"certification"' is not assignable to type 'UnderSeveralLaws<["gdpr", "second"], ${BOTH}, "standard-contractual-clauses", "a store's safeguard is one of those, which every law admits, or one per law: { gdpr: …, second: … } or { gdpr: …, otherwise: … }"> | undefined'.`,
    ],
    [
      "a law left unanswered, and names it",
      "unanswered",
      `Property 'second' is missing in type '{ gdpr: "certification"; }' but required in type 'EachLaw<"gdpr" | "second", ${BOTH}, "a key is a law the app is under, or otherwise for the laws not named">'.`,
    ],
    [
      "otherwise beside no law, and names a law it lacks",
      "otherwiseAlone",
      `Property 'gdpr' is missing in type '{ otherwise: "treaty"; }' but required in type 'AndOtherwise<"gdpr", "second", ${BOTH}, "otherwise answers for the laws left out, and a law named is given a value, never undefined">'.`,
    ],
    [
      "a law given undefined, and says a law named is given a value",
      "undefinedUnder",
      `Property 'otherwise' is missing in type '{ gdpr: "certification"; second: undefined; }' but required in type 'AndOtherwise<"gdpr", "second", ${BOTH}, "otherwise answers for the laws left out, and a law named is given a value, never undefined">'.`,
    ],
  ])("refuses %s", (_, name, declared) => {
    expect(said("refused", name)).toEqual([declared]);
  });

  const NOWHERE =
    "none: a safeguard allows keeping data in a location, so declare the location beside it";
  const EACH_GIVEN = '{ gdpr: "certification"; second: "treaty"; }';

  it.each([
    [
      "one for a law that takes none there, under that law's name",
      "untaken",
      "Type '\"treaty\"' is not assignable to type '\"none: second takes none for a store kept there\"'.",
    ],
    [
      "one per law without a location",
      "unplaced",
      `Type '${EACH_GIVEN}' is not assignable to type '"${NOWHERE}"'.`,
    ],
    [
      "one under a law's name where no law takes one",
      "namedWhereNoLawTakes",
      "Type '{ gdpr: \"certification\"; }' is not assignable to type '\"none: no law the app is under takes one for a store kept there\"'.",
    ],
    [
      "one that names no law, and says what to write",
      "empty",
      `Type '{}' is not assignable to type 'UnderSeveralLaws<["gdpr", "second"], ${BOTH}, "standard-contractual-clauses", "a store's safeguard is one of those, which every law admits, or one per law: { gdpr: …, second: … } or { gdpr: …, otherwise: … }"> | undefined'.`,
    ],
    [
      "one that names no law where one law takes one, by the law it lacks",
      "emptyForOne",
      'Type \'{}\' is not assignable to type \'"binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | "standard-contractual-clauses" | { readonly gdpr: "binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | "standard-contractual-clauses"; readonly second?: NoSafeguard<...>; } | undefined\'.',
    ],
    [
      "one that names no law without a location",
      "emptyUnplaced",
      `Type '{}' is not assignable to type '"${NOWHERE}"'.`,
    ],
  ])("refuses %s, by the store's own location", (_, name, declared) => {
    expect(said("refused", name)).toEqual([declared]);
  });

  it("names the options by one name, and the group of locations by what the laws take there", () => {
    for (const name of ["whereNoLawTakes", "oneLawsAlone", "unanswered"]) {
      expect(errors.get("refused")?.get(name)?.[0]?.first).toMatch(
        /does not satisfy the expected type 'StoreByLocation<\["gdpr", "second"\]>'\.$/,
      );
    }
  });

  const TOLD = (key: string, word: string, admitted: string) => [
    `The types of 'safeguard.${key}' are incompatible between these types.`,
    `Type '"${word}"' is not assignable to type '${admitted} | undefined'.`,
  ];

  it.each([
    [
      "a word for an occasional transfer alone",
      "occasional",
      TOLD("second", "exception", '"standard-contractual-clauses" | "treaty"'),
    ],
    [
      "a derogation under the GDPR's name",
      "derogation",
      TOLD(
        "gdpr",
        "derogation",
        '"binding-corporate-rules" | "certification" | "code-of-conduct" | "standard-contractual-clauses"',
      ),
    ],
    [
      "the safeguard of another country's decision",
      "anotherCountrys",
      TOLD(
        "gdpr",
        "pipa",
        '"appi" | "binding-corporate-rules" | "certification" | "code-of-conduct" | "standard-contractual-clauses"',
      ),
    ],
  ])(
    "refuses %s under a law's name, by the words that law has where the store is kept",
    (_, name, [at, says]) => {
      expect(said("refused", name)).toEqual([says]);
      expect(lines("refused", name)).toContain(at);
    },
  );

  it("refuses a law the app is not under, by its name", () => {
    expect(said("refused", "notALaw")).toEqual([
      expect.stringMatching(
        /^Object literal may only specify known properties, and 'third' does not exist in type /,
      ),
    ]);
  });
});

describe("what takes a store's options under two laws", () => {
  it.each(Object.keys(SITE_TYPES))(
    "%s takes one per law, and no word a law does not have",
    (site) => {
      expect(said("sites", site)).toBeUndefined();
      expect(said("sites", `${site}Control`)).toHaveLength(1);
    },
  );

  it("refuses nothing else", () => {
    expect(refused("sites")).toEqual(
      Object.keys(SITE_TYPES)
        .map((site) => `${site}Control`)
        .sort(),
    );
  });
});

describe("what the compiler says of a store's options under three laws, one of which takes none there", () => {
  const TWO_TAKE =
    '"safeguard of a store kept where gdpr takes a safeguard, second takes a safeguard, third takes none"';
  const UNTAKEN =
    "Type '\"treaty\"' is not assignable to type '\"none: third takes none for a store kept there\"'.";

  it("takes one under each law that takes one, and otherwise for those of them not named", () => {
    expect(refused("three")).toEqual(["unanswered", "untaken", "untakenBesideOtherwise"]);
  });

  it("tells the law that takes none so under its name, beside otherwise too", () => {
    expect(said("three", "untaken")).toEqual([UNTAKEN]);
    expect(said("three", "untakenBesideOtherwise")).toEqual([UNTAKEN]);
  });

  it("still names a law left unanswered, and otherwise", () => {
    expect(said("three", "unanswered")).toEqual([
      `Property 'second' is missing in type '{ gdpr: "certification"; }' but required in type 'EachLaw<"gdpr" | "second", ${TWO_TAKE}, "a key is a law the app is under, or otherwise for the laws not named">'.`,
    ]);
  });
});

describe("what placementOf takes", () => {
  it("takes the location and the safeguard apart under the GDPR alone, as it did", () => {
    expect(refused("placedUnderOne")).toEqual(["notOptions", "perLawApart"]);
    expect(said("placedUnderOne", "notOptions")).toEqual([
      'Type \'42\' has no properties in common with type \'{ readonly location?: DataLocation | undefined; readonly safeguard?: "appi" | "binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | ... 4 more ... | undefined; }\'.',
    ]);
  });

  it("takes under two laws the options whole, a definition's two, and one alone or per law", () => {
    expect(refused("placedUnderTwo")).toEqual([
      "noLocation",
      "noSafeguard",
      "noWord",
      "notOptions",
    ]);
  });

  it("refuses under two laws, with nothing beside it to say where, what no store declares under a law", () => {
    expect(lines("placedUnderTwo", "noSafeguard")).toEqual([
      "The types of 'safeguard.gdpr' are incompatible between these types.",
    ]);
    expect(said("placedUnderTwo", "noSafeguard")?.[0]).toMatch(
      /^Type 'number' is not assignable to type /,
    );
    expect(lines("placedUnderTwo", "noWord")).toEqual([
      "The types of 'safeguard.gdpr' are incompatible between these types.",
    ]);
    expect(said("placedUnderTwo", "noWord")?.[0]).toMatch(
      /^Type '"nope"' is not assignable to type /,
    );
    expect(said("placedUnderTwo", "noLocation")?.[0]).toMatch(
      /^Type '\{ gdpr: number; \}' is not assignable to type /,
    );
  });
});
