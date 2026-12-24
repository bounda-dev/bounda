import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
};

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

const PROJECTS = {
  one: { "declared.ts": cases(UNDER_ONE, ALIASES_UNDER_ONE) },
  taken: { "second.ts": SECOND, "declared.ts": cases(TAKEN, ALIASES_UNDER_TWO) },
  refused: { "second.ts": SECOND, "declared.ts": cases(REFUSED) },
} as const;

interface CompileError {
  // The first line of the message, which names the type the value is held to.
  readonly first: string;
  // The deepest one, which says what is wrong with what is declared.
  readonly says: string;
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
        const [, row, message = first] =
          /declared\.ts\((\d+),\d+\): error TS\d+: (.*)$/.exec(first) ?? [];
        const [, name = first] =
          /^export (?:const|type) (\w+)/.exec(lines[Number(row) - 1] ?? "") ?? [];
        found.set(name, [
          ...(found.get(name) ?? []),
          { first: message, says: (deeper.at(-1) ?? message).trim() },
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
  ])("refuses %s", (_, name, declared) => {
    expect(said("refused", name)).toEqual([declared]);
  });

  it("names the options by one name, and the group of locations by what the laws take there", () => {
    for (const name of ["whereNoLawTakes", "oneLawsAlone", "unanswered"]) {
      expect(errors.get("refused")?.get(name)?.[0]?.first).toMatch(
        /does not satisfy the expected type 'StoreByLocation<\["gdpr", "second"\]>'\.$/,
      );
    }
  });

  // The compiler holds a value per law to every location's at once, so what it says of one of
  // these may be of another location: the start says which, as `placement.test.ts` pins.
  it.each([
    ["a word for an occasional transfer alone", "occasional"],
    ["a derogation under the GDPR's name", "derogation"],
    ["a safeguard for a law that takes none there", "untaken"],
    ["a law the app is not under", "notALaw"],
    ["the safeguard of another country's decision", "anotherCountrys"],
    ["one per law without a location", "unplaced"],
  ])("refuses %s", (_, name) => {
    expect(said("refused", name)).toHaveLength(1);
  });
});
