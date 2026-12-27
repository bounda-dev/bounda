import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const source = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

// A law Bounda does not admit, which only the second project is under, beside the GDPR: it has two
// kinds, one of them the GDPR's too; Great Britain is its territory, and it takes France and the
// United States for adequate as a whole, Japan for some recipients alone, under a safeguard of its
// own, and anywhere else one of two, one of them the GDPR's too.
const SECOND = `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {
    readonly second: {
      readonly kind: "service-provider" | "third-party";
      readonly transfer: {
        readonly within: "GB";
        readonly adequate: "FR" | "US";
        readonly partial: { readonly JP: "bridge" };
        readonly safeguard: "treaty" | "standard-contractual-clauses";
        readonly occasional: never;
      };
    };
  }
}
declare module "@bounda-dev/core" {
  interface LawReadings<Category> {
    readonly second: { readonly requires: false; readonly ends: never; readonly weighs: false; readonly keeps: false };
  }
}
declare module "@bounda-dev/core/register" {
  interface Register {
    readonly laws: ["gdpr", "second"];
  }
}
`;

const HEAD = `
import type { AppRecipientDeclaration, NamesRecipient } from "@bounda-dev/core/recipient";
type Recipient = AppRecipientDeclaration;
type Expect<Check extends true> = Check;
`;

// A recipient as an implementation exports it, typed as `+types` types it, and the check
// `.bounda/types.ts` holds its module to, by the case it stands for.
const cases = (declared: Readonly<Record<string, string>>): string =>
  [
    HEAD,
    ...Object.entries(declared).flatMap(([name, recipient]) => [
      `export const ${name} = ${recipient} satisfies Recipient;`,
      `export type ${name}Checked = Expect<NamesRecipient<"customer.mailer.${name}", { readonly recipient: ${recipient.replaceAll(/([{,]) /g, "$1 readonly ").replaceAll(",", ";")} }>>;`,
    ]),
  ].join("\n");

// A `Register` written by hand whose `laws` is no list of laws: none.
const NONE = `
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/register" {
  interface Register {
    readonly laws: [];
  }
}
`;

// One whose `laws` is `any`, which every type is: no list of laws either.
const ANYTHING = NONE.replace("readonly laws: [];", "readonly laws: any;");

// What a project that registered each of those is under. The last is a control, which the compiler
// refuses: no laws are not read as they are.
const REGISTERED = `
import type { RegisteredLaws } from "@bounda-dev/core/law";
// The same type, and not any, which every type extends.
type Same<Left, Right> = (<T>() => T extends Left ? 1 : 2) extends (<T>() => T extends Right ? 1 : 2) ? true : false;
export type unregistered = Expect<Same<RegisteredLaws<{}>, ["gdpr"]>>;
export type empty = Expect<Same<RegisteredLaws<{ readonly laws: [] }>, ["gdpr"]>>;
export type unknownLaw = Expect<Same<RegisteredLaws<{ readonly laws: ["pipeda"] }>, ["gdpr"]>>;
export type oneUnknown = Expect<Same<RegisteredLaws<{ readonly laws: ["gdpr", "pipeda"] }>, ["gdpr"]>>;
export type anyWords = Expect<Same<RegisteredLaws<{ readonly laws: string[] }>, ["gdpr"]>>;
export type anyNumber = Expect<Same<RegisteredLaws<{ readonly laws: "gdpr"[] }>, ["gdpr"]>>;
export type twice = Expect<Same<RegisteredLaws<{ readonly laws: ["gdpr", "gdpr"] }>, ["gdpr"]>>;
export type anything = Expect<Same<RegisteredLaws<{ readonly laws: any }>, ["gdpr"]>>;
export type asItIs = Expect<Same<RegisteredLaws<{ readonly laws: readonly ["gdpr"] }>, readonly ["gdpr"]>>;
export type control = Expect<Same<RegisteredLaws<{ readonly laws: [] }>, []>>;
`;

const AT = '{ name: "Acme", kind: "third-party"';

const UNDER_ONE = {
  inside: `${AT}, country: "FR", safeguard: "certification" }`,
  adequate: `${AT}, country: "CH", safeguard: "certification" }`,
  partial: `${AT}, country: "US", safeguard: "pipeda" }`,
  outside: `${AT}, country: "IN", safeguard: "pipeda" }`,
  ungiven: `${AT}, country: "IN" }`,
  kind: '{ name: "Acme", kind: "partner", country: "FR" }',
  kindPerLaw: '{ name: "Acme", kind: { gdpr: "processor" }, country: "FR" }',
  safeguardPerLaw: `${AT}, country: "IN", safeguard: { gdpr: "certification" } }`,
  safeguardOtherwise: `${AT}, country: "IN", safeguard: { otherwise: "certification" } }`,
  given: `${AT}, country: "IN", safeguard: "certification" }`,
};

const UNDER_TWO = {
  nowhere: `${AT}, country: "FR", safeguard: "treaty" }`,
  nowhereNamed: `${AT}, country: "FR", safeguard: { gdpr: "certification" } }`,
  untaken: `${AT}, country: "US", safeguard: { gdpr: "certification", second: "treaty" } }`,
  ungiven: `${AT}, country: "IN" }`,
  ungivenToOne: `${AT}, country: "US" }`,
  alone: `${AT}, country: "IN", safeguard: "certification" }`,
  aloneToOne: `${AT}, country: "CH", safeguard: "certification" }`,
  unanswered: `${AT}, country: "IN", safeguard: { gdpr: "certification" } }`,
  undefinedUnder: `${AT}, country: "IN", safeguard: { gdpr: "certification", second: undefined } }`,
  notAdmitted: `${AT}, country: "IN", safeguard: { gdpr: "treaty", second: "treaty" } }`,
  anotherCountrys: `${AT}, country: "JP", safeguard: { gdpr: "pipa", second: "bridge" } }`,
  notALaw: `${AT}, country: "IN", safeguard: { gdpr: "certification", third: "treaty" } }`,
  otherLawAlone: `${AT}, country: "IN", safeguard: { third: "treaty" } }`,
  otherLawToOne: `${AT}, country: "CH", safeguard: { third: "treaty" } }`,
  restAlone: `${AT}, country: "IN", safeguard: { otherwise: "certification" } }`,
  rest: `${AT}, country: "IN", safeguard: { gdpr: "certification", otherwise: "treaty" } }`,
  kindRestAlone: '{ name: "Acme", kind: { otherwise: "third-party" }, country: "FR" }',
  kindAlone: '{ name: "Acme", kind: "processor", country: "FR" }',
  kindUnanswered: '{ name: "Acme", kind: { gdpr: "processor" }, country: "FR" }',
  bothAdmit: `${AT}, country: "IN", safeguard: "standard-contractual-clauses" }`,
  each: `{ name: "Acme", kind: { gdpr: "processor", second: "service-provider" }, country: "IN", safeguard: { gdpr: "certification", second: "treaty" } }`,
  kindRest: `{ name: "Acme", kind: { gdpr: "processor", otherwise: "third-party" }, country: "FR" }`,
  oneTakes: `${AT}, country: "US", safeguard: { gdpr: "data-privacy-framework" } }`,
  oneTakesAlone: `${AT}, country: "US", safeguard: "data-privacy-framework" }`,
  oneTakesNamed: `${AT}, country: "CH", safeguard: { second: "treaty" } }`,
  partialOfEach: `${AT}, country: "JP", safeguard: { gdpr: "appi", second: "bridge" } }`,
  noneTakes: `${AT}, country: "FR" }`,
  within: `${AT}, country: "GB", safeguard: "certification" }`,
  tooMany: `${AT}, country: "IN", safeguard: { gdpr: "certification", second: "treaty", third: "treaty" } }`,
};

// Under the UK GDPR, alone and beside the GDPR.
const UNDER_UK = {
  inside: `${AT}, country: "GB", safeguard: "idta" }`,
  adequate: `${AT}, country: "FR", safeguard: "idta" }`,
  european: `${AT}, country: "US", safeguard: "data-privacy-framework" }`,
  clauses: `${AT}, country: "BR", safeguard: "standard-contractual-clauses" }`,
  ungiven: `${AT}, country: "US" }`,
  kind: '{ name: "Acme", kind: "partner", country: "FR" }',
  given: `${AT}, country: "US", safeguard: "uk-us-data-bridge" }`,
  addendum: `${AT}, country: "BR", safeguard: "addendum" }`,
  nearby: `${AT}, country: "IE" }`,
};

const UNDER_GDPR_AND_UK = {
  each: `${AT}, country: "US", safeguard: { gdpr: "data-privacy-framework", "uk-gdpr": "uk-us-data-bridge" } }`,
  ukAlone: `${AT}, country: "BR", safeguard: { "uk-gdpr": "idta" } }`,
  none: `${AT}, country: "GB" }`,
  alone: `${AT}, country: "IN", safeguard: "certification" }`,
  unanswered: `${AT}, country: "US", safeguard: { gdpr: "data-privacy-framework" } }`,
  mixed: `${AT}, country: "US", safeguard: { gdpr: "uk-us-data-bridge", "uk-gdpr": "uk-us-data-bridge" } }`,
};

// Under the FADP alone.
const UNDER_FADP = {
  inside: `${AT}, country: "CH", safeguard: "treaty" }`,
  adequate: `${AT}, country: "FR", safeguard: "treaty" }`,
  european: `${AT}, country: "US", safeguard: "data-privacy-framework" }`,
  clauses: `${AT}, country: "BR", safeguard: "standard-contractual-clauses" }`,
  ungiven: `${AT}, country: "JP" }`,
  given: `${AT}, country: "US", safeguard: "swiss-us-data-privacy-framework" }`,
  nearby: `${AT}, country: "GB" }`,
};
const UNDER_GDPR_AND_FADP = {
  each: `${AT}, country: "US", safeguard: { gdpr: "data-privacy-framework", fadp: "swiss-us-data-privacy-framework" } }`,
  fadpAlone: `${AT}, country: "BR", safeguard: { fadp: "recognised-standard-clauses" } }`,
  none: `${AT}, country: "CH" }`,
};

// Under the LGPD alone.
const UNDER_LGPD = {
  inside: `${AT}, country: "BR", safeguard: "necessity" }`,
  adequate: `${AT}, country: "FR", safeguard: "necessity" }`,
  clauses: `${AT}, country: "US", safeguard: "standard-contractual-clauses" }`,
  ungiven: `${AT}, country: "GB" }`,
  given: `${AT}, country: "US", safeguard: "brazilian-standard-clauses" }`,
  occasional: `${AT}, country: "CH", safeguard: "specific-consent" }`,
  nearby: `${AT}, country: "PT" }`,
};
const UNDER_GDPR_AND_LGPD = {
  each: `${AT}, country: "US", safeguard: { gdpr: "data-privacy-framework", lgpd: "brazilian-standard-clauses" } }`,
  lgpdAlone: `${AT}, country: "GB", safeguard: { lgpd: "vital-interests" } }`,
  none: `${AT}, country: "BR" }`,
};

// Under the CCPA alone.
const UNDER_CCPA = {
  given: '{ name: "Acme", kind: "service-provider", country: "US" }',
  third: '{ name: "Acme", kind: "third-party", country: "US" }',
  abroad: '{ name: "Acme", kind: "contractor", country: "IN" }',
  sold: '{ name: "Acme", kind: "sale", country: "US" }',
  shared: '{ name: "Acme", kind: "sharing", country: "US" }',
  kind: '{ name: "Acme", kind: "processor", country: "US" }',
  safeguard: '{ name: "Acme", kind: "contractor", country: "US", safeguard: "certification" }',
};
const UNDER_GDPR_AND_CCPA = {
  each: '{ name: "Acme", kind: { gdpr: "processor", ccpa: "service-provider" }, country: "IN", safeguard: { gdpr: "certification" } }',
  sold: '{ name: "Acme", kind: { gdpr: "controller", ccpa: "sale" }, country: "FR" }',
  alone: '{ name: "Acme", kind: "processor", country: "FR" }',
  unanswered: '{ name: "Acme", kind: { gdpr: "processor" }, country: "FR" }',
};

const registering = (laws: string): string => `
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/register" {
  interface Register {
    readonly laws: ${laws};
  }
}
`;

// Those of them the laws take.
const TAKEN_UNDER_TWO = [
  "each",
  "kindRest",
  "oneTakes",
  "oneTakesNamed",
  "partialOfEach",
  "noneTakes",
];

// The module's own type, as the generated check reads it: its words are still words.
const AS_TYPED = [...TAKEN_UNDER_TWO, "alone"]
  .map(
    (name) =>
      `export type ${name}Typed = Expect<NamesRecipient<"customer.mailer.${name}", { readonly recipient: typeof ${name} }>>;`,
  )
  .join("\n");

// What an app reads of a recipient whose country it does not know.
const READ = `
export const nameRead = (recipient: Recipient): string => recipient.name;
export const kindRead: Recipient["kind"] = { gdpr: "processor", second: "service-provider" };
export const formerlyRead = (recipient: Recipient): readonly string[] => recipient.formerly ?? [];
export const kindReadWrong: Recipient["kind"] = "processor";
`;

const UNDER_NONE = { ungiven: UNDER_ONE.ungiven, given: UNDER_ONE.given };

// A law that reads its kind under its own name alone, beside the GDPR, beside it and the FADP, and
// alone. It regulates no transfer.
const naming = (laws: string): string => `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {
    readonly strict: {
      readonly kind: "service-provider" | "third-party";
      readonly ownName: "kind";
    };
  }
}
declare module "@bounda-dev/core" {
  interface LawReadings<Category> {
    readonly strict: { readonly requires: false; readonly ends: never; readonly weighs: false; readonly keeps: false };
  }
}
declare module "@bounda-dev/core/register" {
  interface Register {
    readonly laws: ${laws};
  }
}
`;

const kindIn = (kind: string): string => `{ name: "Acme", kind: ${kind}, country: "FR" }`;
const UNDER_NAMED = {
  each: kindIn('{ gdpr: "processor", strict: "service-provider" }'),
  rest: kindIn('{ strict: "third-party", otherwise: "processor" }'),
  alone: kindIn('"third-party"'),
  unanswered: kindIn('{ gdpr: "processor" }'),
  restForIt: kindIn('{ gdpr: "processor", otherwise: "third-party" }'),
  restAlone: kindIn('{ otherwise: "third-party" }'),
  notItsWord: kindIn('{ gdpr: "processor", strict: "processor" }'),
};
const UNDER_NAMED_OF_THREE = {
  rest: kindIn('{ gdpr: "processor", strict: "third-party", otherwise: "joint-controller" }'),
  restOfBoth: kindIn('{ strict: "third-party", otherwise: "processor" }'),
  unanswered: kindIn('{ gdpr: "processor" }'),
  restForIt: kindIn('{ gdpr: "processor", otherwise: "third-party" }'),
};
const UNDER_NAMED_ALONE = { given: kindIn('"service-provider"'), other: kindIn('"processor"') };

const PROJECTS = {
  named: {
    "laws.ts": naming('["gdpr", "strict"]'),
    "declared.ts": `${cases(UNDER_NAMED)}
export type aloneTyped = Expect<NamesRecipient<"customer.mailer.alone", { readonly recipient: typeof alone }>>;`,
  },
  namedOfThree: {
    "laws.ts": naming('["gdpr", "fadp", "strict"]'),
    "declared.ts": cases(UNDER_NAMED_OF_THREE),
  },
  namedAlone: { "laws.ts": naming('["strict"]'), "declared.ts": cases(UNDER_NAMED_ALONE) },
  uk: { "laws.ts": registering('["uk-gdpr"]'), "declared.ts": cases(UNDER_UK) },
  gdprAndUk: {
    "laws.ts": registering('["gdpr", "uk-gdpr"]'),
    "declared.ts": cases(UNDER_GDPR_AND_UK),
  },
  fadp: { "laws.ts": registering('["fadp"]'), "declared.ts": cases(UNDER_FADP) },
  gdprAndFadp: {
    "laws.ts": registering('["gdpr", "fadp"]'),
    "declared.ts": cases(UNDER_GDPR_AND_FADP),
  },
  lgpd: { "laws.ts": registering('["lgpd"]'), "declared.ts": cases(UNDER_LGPD) },
  gdprAndLgpd: {
    "laws.ts": registering('["gdpr", "lgpd"]'),
    "declared.ts": cases(UNDER_GDPR_AND_LGPD),
  },
  ccpa: { "laws.ts": registering('["ccpa"]'), "declared.ts": cases(UNDER_CCPA) },
  gdprAndCcpa: {
    "laws.ts": registering('["gdpr", "ccpa"]'),
    "declared.ts": cases(UNDER_GDPR_AND_CCPA),
  },
  one: { "declared.ts": cases(UNDER_ONE) },
  two: { "second.ts": SECOND, "declared.ts": `${cases(UNDER_TWO)}\n${AS_TYPED}\n${READ}` },
  none: { "registered.ts": NONE, "declared.ts": `${cases(UNDER_NONE)}\n${REGISTERED}` },
  anything: { "registered.ts": ANYTHING, "declared.ts": cases(UNDER_NONE) },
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
  directory = await mkdtemp(join(tmpdir(), "bounda-recipient-errors-"));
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
              "@bounda-dev/core": [source("personal-data.ts")],
              "@bounda-dev/core/recipient": [source("recipient.ts")],
              "@bounda-dev/core/law": [source("law.ts")],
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
          { first: message, says: (deeper.at(-1) ?? message).trim() },
        ]);
      }
      errors.set(project, found);
    }),
  );
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

const said = (project: keyof typeof PROJECTS, name: string): readonly string[] | undefined =>
  errors
    .get(project)
    ?.get(name)
    ?.map(({ says }) => says);

const checked = (sentence: string): readonly string[] => [
  `Type '${JSON.stringify(sentence)}' does not satisfy the constraint 'true'.`,
];

describe("what the compiler says of a recipient under the GDPR alone", () => {
  it.each([
    [
      "a safeguard within the European Economic Area",
      "inside",
      "Type '\"certification\"' is not assignable to type '\"none: it is in the European Economic Area\"'.",
      "Implementation customer.mailer.inside: FR is in the European Economic Area, so recipient takes no safeguard: remove it",
    ],
    [
      "a safeguard where a decision covers the country whole",
      "adequate",
      "Type '\"certification\"' is not assignable to type '\"none: an adequacy decision covers the whole country\"'.",
      "Implementation customer.mailer.adequate: an adequacy decision covers CH whole, so recipient takes no safeguard: remove it",
    ],
    [
      "the safeguard of another country's decision",
      "partial",
      'Type \'"pipeda"\' is not assignable to type \'"binding-corporate-rules" | "certification" | "code-of-conduct" | "data-privacy-framework" | "derogation" | "standard-contractual-clauses"\'.',
      'Implementation customer.mailer.partial: US takes safeguard "data-privacy-framework" when its adequacy decision covers the recipient, or "standard-contractual-clauses" or another of articles 46 to 49',
    ],
    [
      "one where no decision covers the country",
      "outside",
      'Type \'"pipeda"\' is not assignable to type \'"binding-corporate-rules" | "certification" | "code-of-conduct" | "derogation" | "standard-contractual-clauses"\'.',
      'Implementation customer.mailer.outside: no adequacy decision covers IN, so recipient takes a safeguard: "standard-contractual-clauses" or another of articles 46 to 49',
    ],
    [
      "a kind the GDPR does not name",
      "kind",
      "Type '\"partner\"' is not assignable to type 'RecipientKind'.",
      "Implementation customer.mailer.kind: recipient does not say who receives the data; type it with satisfies Port.Recipient",
    ],
  ])("is, of %s, what it said before laws", (_, name, declared, generated) => {
    expect(said("one", name)).toEqual([declared]);
    expect(said("one", `${name}Checked`)).toEqual(checked(generated));
  });

  it("names the declaration by the type it had before laws", () => {
    for (const name of ["inside", "adequate", "partial", "outside", "ungiven"]) {
      expect(errors.get("one")?.get(name)?.[0]?.first).toMatch(
        /does not satisfy the expected type 'RecipientDeclaration'\.$/,
      );
    }
    expect(errors.get("one")?.get("ungiven")?.[0]?.says).toMatch(
      /^Property 'safeguard' is missing in type /,
    );
    expect(said("one", "ungivenChecked")).toEqual(
      checked(
        'Implementation customer.mailer.ungiven: no adequacy decision covers IN, so recipient takes a safeguard: "standard-contractual-clauses" or another of articles 46 to 49',
      ),
    );
  });

  it.each([
    ["a kind under the law's name", "kindPerLaw", "kind"],
    ["a safeguard under the law's name", "safeguardPerLaw", "safeguard"],
    ["a safeguard under otherwise", "safeguardOtherwise", "safeguard"],
  ])("refuses %s, in the words of the start", (_, name, field) => {
    expect(said("one", name)).toHaveLength(1);
    expect(said("one", `${name}Checked`)).toEqual(
      checked(
        `Implementation customer.mailer.${name}: recipient gives its ${field} per law, and the app is under one: give the value alone`,
      ),
    );
  });

  it("says nothing of a recipient that gives the safeguard its country takes", () => {
    expect([...(errors.get("one")?.keys() ?? [])].sort()).toEqual(
      Object.keys(UNDER_ONE)
        .filter((name) => name !== "given")
        .flatMap((name) => [name, `${name}Checked`])
        .sort(),
    );
  });
});

describe("what the compiler says of a recipient under two laws", () => {
  const UNDER_BOTH = (field: string, every: string) =>
    `'UnderSeveralLaws<["gdpr", "second"], ${field}, ${every}, "a recipient's kind is one of those, which every law admits, or one per law: { gdpr: …, second: … } or { gdpr: …, otherwise: … }">'`;
  const EACH = (field: string) =>
    `'EachLaw<"gdpr" | "second", ${field}, "a key is a law the app is under, or otherwise for the laws not named">'`;
  const SAFEGUARD = (laws: string, where: string, listed: string) =>
    `'EachLaw<${laws}, "safeguard in a country where ${where}", "a recipient's safeguard rests on a rule or a contract of one law: give one per law, { ${listed} }">'`;
  const EACH_SAFEGUARD = SAFEGUARD(
    '"gdpr" | "second"',
    "gdpr takes a safeguard, second takes a safeguard",
    "gdpr: …, second: …",
  );
  const UNDER_EACH = (laws: string, where: string, listed: string) =>
    `'UnderEachName<[${laws}], "safeguard in a country where ${where}", "a recipient's safeguard rests on a rule or a contract of one law: give one per law, { ${listed} }">'`;
  const EACH_ALONE = UNDER_EACH(
    '"gdpr", "second"',
    "gdpr takes a safeguard, second takes a safeguard",
    "gdpr: …, second: …",
  );
  const ALONE = (word: string, listed: string) =>
    `recipient gives its safeguard "${word}" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { ${listed} }`;

  it.each([
    [
      "a safeguard where no law takes one",
      "nowhere",
      "Type '\"treaty\"' is not assignable to type '\"none: no law the app is under takes one for a recipient there\"'.",
      "no law the app is under takes a safeguard in FR, so recipient takes none: remove it",
    ],
    [
      "none where both take one: the laws that do",
      "ungiven",
      null,
      "recipient gives no safeguard, and gdpr and second take one in IN: give each the safeguard the transfer rests on",
    ],
    [
      "none where one takes one: the law that does",
      "ungivenToOne",
      null,
      "recipient gives no safeguard, and gdpr takes one in US: give it the safeguard the transfer rests on",
    ],
    [
      "a safeguard one law alone has, given alone",
      "alone",
      `Type '"certification"' is not assignable to type ${EACH_ALONE}.`,
      ALONE("certification", "gdpr: …, second: …"),
    ],
    [
      "one both have, given alone: each law's is its own",
      "bothAdmit",
      `Type '"standard-contractual-clauses"' is not assignable to type ${EACH_ALONE}.`,
      ALONE("standard-contractual-clauses", "gdpr: …, second: …"),
    ],
    [
      "one given alone where one law takes one: that law",
      "oneTakesAlone",
      `Type '"data-privacy-framework"' is not assignable to type ${UNDER_EACH('"gdpr"', "gdpr takes a safeguard or its own decision for US, second takes none", "gdpr: …")}.`,
      ALONE("data-privacy-framework", "gdpr: …"),
    ],
    [
      "one the law that takes one there does not admit, given alone",
      "aloneToOne",
      `Type '"certification"' is not assignable to type ${UNDER_EACH('"second"', "gdpr takes none, second takes a safeguard", "second: …")}.`,
      ALONE("certification", "second: …"),
    ],
    [
      "one under otherwise, beside a law",
      "rest",
      `Object literal may only specify known properties, and 'otherwise' does not exist in type ${EACH_SAFEGUARD}.`,
      'recipient gives otherwise "treaty" for its safeguard, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }',
    ],
    [
      "one under otherwise, beside no law",
      "restAlone",
      `Object literal may only specify known properties, and 'otherwise' does not exist in type ${EACH_SAFEGUARD}.`,
      'recipient gives otherwise "certification" for its safeguard, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, second: … }',
    ],
    [
      "a law left unanswered: the law",
      "unanswered",
      `Property 'second' is missing in type '{ gdpr: "certification"; }' but required in type ${EACH_SAFEGUARD}.`,
      "recipient gives its safeguard under gdpr and leaves second unanswered: add second",
    ],
    [
      "a law given undefined: the words it takes",
      "undefinedUnder",
      `Type 'undefined' is not assignable to type '"standard-contractual-clauses" | "treaty"'.`,
      "recipient gives its safeguard under second as undefined, which leaves second unanswered: give second a value",
    ],
    [
      "a kind one law alone has, given alone",
      "kindAlone",
      `Type '"processor"' is not assignable to type ${UNDER_BOTH('"kind"', '"third-party"')}.`,
      'recipient gives its kind "processor" alone, which second does not admit: give one per law, { gdpr: …, second: … } or { gdpr: …, otherwise: … }',
    ],
    [
      "a kind that leaves a law unanswered",
      "kindUnanswered",
      `Property 'second' is missing in type '{ gdpr: "processor"; }' but required in type ${EACH('"kind"')}.`,
      "recipient gives its kind under gdpr and leaves second unanswered: add second, or otherwise for the laws not named",
    ],
  ])(
    "says, of %s, what is wrong where it is declared and by its name",
    (_, name, declared, generated) => {
      if (declared === null) {
        expect(errors.get("two")?.get(name)?.[0]?.says).toMatch(
          /^Property 'safeguard' is missing in type /,
        );
      } else expect(said("two", name)).toEqual([declared]);
      expect(said("two", `${name}Checked`)).toEqual(
        checked(`Implementation customer.mailer.${name}: ${generated}`),
      );
    },
  );

  it.each([
    [
      "a safeguard named for a law, where no law takes one",
      "nowhereNamed",
      "no law the app is under takes a safeguard in FR, so recipient takes none: remove it",
    ],
    [
      "a safeguard for a law that takes none in the country",
      "untaken",
      "recipient gives its safeguard for second, which takes none in US: leave second out",
    ],
    [
      "a word a law does not admit under its name",
      "notAdmitted",
      'recipient gives its safeguard "treaty" under gdpr, which gdpr does not admit',
    ],
    [
      "the safeguard of another country's decision under a law's name",
      "anotherCountrys",
      'recipient gives its safeguard "pipa" under gdpr, which gdpr does not admit',
    ],
    [
      "a law the app is not under",
      "notALaw",
      'recipient gives its safeguard for "third", which is not a law the app is under: laws names "gdpr", "second"',
    ],
    [
      "a law the app is not under, alone",
      "otherLawAlone",
      'recipient gives its safeguard for "third", which is not a law the app is under: laws names "gdpr", "second"',
    ],
    [
      "a law the app is not under, alone, where one law takes one",
      "otherLawToOne",
      'recipient gives its safeguard for "third", which is not a law the app is under: laws names "gdpr", "second"',
    ],
    [
      "an otherwise beside no law",
      "kindRestAlone",
      "recipient gives otherwise for its kind and names no law: give the value alone if every law admits it, or one per law, { gdpr: …, second: … }",
    ],
    [
      "a safeguard within one law's territory, which the other takes for adequate",
      "within",
      "no law the app is under takes a safeguard in GB, so recipient takes none: remove it",
    ],
    [
      "a law too many beside those that answer",
      "tooMany",
      'recipient gives its safeguard for "third", which is not a law the app is under: laws names "gdpr", "second"',
    ],
  ])("refuses %s where it is declared, and says why by its name", (_, name, generated) => {
    expect(said("two", name)).toHaveLength(1);
    expect(said("two", `${name}Checked`)).toEqual(
      checked(`Implementation customer.mailer.${name}: ${generated}`),
    );
  });

  it.each([
    ["both take a safeguard", "ungiven", "IN", "gdpr takes a safeguard, second takes a safeguard"],
    [
      "one takes one, its own decision's among them",
      "ungivenToOne",
      "US",
      "gdpr takes a safeguard or its own decision for US, second takes none",
    ],
  ])(
    "names the declaration by one name, and a recipient where %s by what each law takes there",
    (_, name, country, taking) => {
      const declared = `{ name: string; kind: "third-party"; country: "${country}"; }`;
      expect(errors.get("two")?.get(name)).toEqual([
        {
          first: `Type '${declared}' does not satisfy the expected type 'RecipientByCountry<["gdpr", "second"]>'.`,
          says: `Property 'safeguard' is missing in type '${declared}' but required in type 'RecipientTo<["gdpr", "second"], "${taking}">'.`,
        },
      ]);
    },
  );

  it("says nothing of a recipient that gives each law what it takes in its country", () => {
    expect([...(errors.get("two")?.keys() ?? [])].sort()).toEqual(
      [
        "aloneTyped",
        "kindReadWrong",
        ...Object.keys(UNDER_TWO)
          .filter((name) => !TAKEN_UNDER_TWO.includes(name))
          .flatMap((name) => [name, `${name}Checked`]),
      ].sort(),
    );
  });

  it("quotes a safeguard given alone in the module's own type, as the module writes it", () => {
    expect(said("two", "aloneTyped")).toEqual(
      said("two", "aloneChecked")?.map((sentence) =>
        sentence.replace("mailer.aloneChecked", "mailer.alone"),
      ),
    );
    expect(said("two", "aloneTyped")?.[0]).toContain('safeguard \\"certification\\" alone');
  });

  it("reads what every recipient has, wherever it is", () => {
    for (const name of ["nameRead", "kindRead", "formerlyRead"]) {
      expect(said("two", name)).toBeUndefined();
    }
    expect(said("two", "kindReadWrong")).toHaveLength(1);
  });
});

describe("what a project is under when the laws it registered are none", () => {
  it.each([
    ["an empty list", "none"],
    ["any", "anything"],
  ] as const)(
    "holds a recipient to the GDPR where they are %s, as a project that registered no laws",
    (_, project) => {
      expect(errors.get(project)?.get("ungiven")?.[0]?.first).toMatch(
        /does not satisfy the expected type 'RecipientDeclaration'\.$/,
      );
      expect(said(project, "ungivenChecked")).toEqual(said("one", "ungivenChecked"));
      expect(said(project, "given")).toBeUndefined();
      expect(said(project, "givenChecked")).toBeUndefined();
    },
  );

  it("reads as the GDPR alone every registered list that is not one of the laws Bounda admits, each once", () => {
    expect([...(errors.get("none")?.keys() ?? [])].sort()).toEqual([
      "control",
      "ungiven",
      "ungivenChecked",
    ]);
  });
});

describe("what the compiler says of a recipient under the UK GDPR alone", () => {
  it.each([
    [
      "a safeguard in the United Kingdom",
      "inside",
      "uk-gdpr takes no safeguard in GB, so recipient takes none: remove it",
    ],
    [
      "a safeguard in the European Economic Area",
      "adequate",
      "uk-gdpr takes no safeguard in FR, so recipient takes none: remove it",
    ],
    [
      "the word of the European decision for the United States",
      "european",
      'recipient gives its safeguard "data-privacy-framework", which uk-gdpr does not admit in US: give "uk-us-data-bridge" when its adequacy decision covers the recipient, or "idta" or another of articles 46 to 49',
    ],
    [
      "the European clauses alone",
      "clauses",
      'recipient gives its safeguard "standard-contractual-clauses", which uk-gdpr does not admit in BR: give "idta" or another of articles 46 to 49',
    ],
    [
      "none where it takes one",
      "ungiven",
      'recipient gives no safeguard, and uk-gdpr takes one in US: give "uk-us-data-bridge" when its adequacy decision covers the recipient, or "idta" or another of articles 46 to 49',
    ],
    [
      "a kind it does not name",
      "kind",
      "recipient does not say who receives the data; type it with satisfies Port.Recipient",
    ],
  ])("refuses %s", (_, name, sentence) => {
    expect(said("uk", name)).toHaveLength(1);
    expect(said("uk", `${name}Checked`)).toEqual(
      checked(`Implementation customer.mailer.${name}: ${sentence}`),
    );
  });

  it("takes its own words, given alone", () => {
    for (const name of ["given", "addendum", "nearby"]) {
      expect(said("uk", name), name).toBeUndefined();
      expect(said("uk", `${name}Checked`), name).toBeUndefined();
    }
  });
});

describe("what the compiler says of a recipient under the GDPR and the UK GDPR", () => {
  it("takes each law's word where that law takes one", () => {
    for (const name of ["each", "ukAlone", "none"]) {
      expect(said("gdprAndUk", name), name).toBeUndefined();
      expect(said("gdprAndUk", `${name}Checked`), name).toBeUndefined();
    }
  });

  it.each([
    [
      "a safeguard given alone",
      "alone",
      'recipient gives its safeguard "certification" alone, which rests on a rule or a contract of one law and answers for no other: give one per law, { gdpr: …, "uk-gdpr": … }',
    ],
    [
      "one that leaves a law out",
      "unanswered",
      "recipient gives its safeguard under gdpr and leaves uk-gdpr unanswered: add uk-gdpr",
    ],
    [
      "the word of one law under the other's name",
      "mixed",
      'recipient gives its safeguard "uk-us-data-bridge" under gdpr, which gdpr does not admit',
    ],
  ])("refuses %s", (_, name, sentence) => {
    expect(said("gdprAndUk", `${name}Checked`)).toEqual(
      checked(`Implementation customer.mailer.${name}: ${sentence}`),
    );
  });
});

describe("what the compiler says of a recipient under the FADP", () => {
  it.each([
    [
      "a safeguard in Switzerland",
      "inside",
      "fadp takes no safeguard in CH, so recipient takes none: remove it",
    ],
    [
      "a safeguard in the European Economic Area",
      "adequate",
      "fadp takes no safeguard in FR, so recipient takes none: remove it",
    ],
    [
      "the word of the European decision for the United States",
      "european",
      'recipient gives its safeguard "data-privacy-framework", which fadp does not admit in US: give "swiss-us-data-privacy-framework" when its adequacy decision covers the recipient, or "recognised-standard-clauses" or another of articles 16 and 17',
    ],
    [
      "the European clauses by the GDPR's word",
      "clauses",
      'recipient gives its safeguard "standard-contractual-clauses", which fadp does not admit in BR: give "recognised-standard-clauses" or another of articles 16 and 17',
    ],
    [
      "none in a country adequate under the GDPR alone",
      "ungiven",
      'recipient gives no safeguard, and fadp takes one in JP: give "recognised-standard-clauses" or another of articles 16 and 17',
    ],
  ])("refuses %s", (_, name, sentence) => {
    expect(said("fadp", name)).toHaveLength(1);
    expect(said("fadp", `${name}Checked`)).toEqual(
      checked(`Implementation customer.mailer.${name}: ${sentence}`),
    );
  });

  it("takes its own words, alone and beside the GDPR's", () => {
    for (const name of ["given", "nearby"]) {
      expect(said("fadp", name), name).toBeUndefined();
      expect(said("fadp", `${name}Checked`), name).toBeUndefined();
    }
    for (const name of ["each", "fadpAlone", "none"]) {
      expect(said("gdprAndFadp", name), name).toBeUndefined();
      expect(said("gdprAndFadp", `${name}Checked`), name).toBeUndefined();
    }
  });
});

describe("what the compiler says of a recipient under the LGPD", () => {
  it.each([
    [
      "a safeguard in Brazil",
      "inside",
      "lgpd takes no safeguard in BR, so recipient takes none: remove it",
    ],
    [
      "a safeguard in the European Economic Area",
      "adequate",
      "lgpd takes no safeguard in FR, so recipient takes none: remove it",
    ],
    [
      "the European clauses by the GDPR's word",
      "clauses",
      'recipient gives its safeguard "standard-contractual-clauses", which lgpd does not admit in US: give "brazilian-standard-clauses" or another of article 33',
    ],
    [
      "none in a country adequate under the GDPR alone",
      "ungiven",
      'recipient gives no safeguard, and lgpd takes one in GB: give "brazilian-standard-clauses" or another of article 33',
    ],
  ])("refuses %s", (_, name, sentence) => {
    expect(said("lgpd", name)).toHaveLength(1);
    expect(said("lgpd", `${name}Checked`)).toEqual(
      checked(`Implementation customer.mailer.${name}: ${sentence}`),
    );
  });

  it("takes its own words, alone and beside the GDPR's", () => {
    for (const name of ["given", "occasional", "nearby"]) {
      expect(said("lgpd", name), name).toBeUndefined();
      expect(said("lgpd", `${name}Checked`), name).toBeUndefined();
    }
    for (const name of ["each", "lgpdAlone", "none"]) {
      expect(said("gdprAndLgpd", name), name).toBeUndefined();
      expect(said("gdprAndLgpd", `${name}Checked`), name).toBeUndefined();
    }
  });
});

describe("what the compiler says of a recipient under a law that reads its kind by its name alone", () => {
  const ONLY = "strict reads one under its own name only";

  it.each([
    [
      "a kind given alone, though both have the word",
      "named",
      "alone",
      `recipient gives its kind "third-party" alone, while ${ONLY}: give one per law, { gdpr: …, strict: … } or { strict: …, otherwise: … }`,
    ],
    [
      "one that leaves it unanswered",
      "named",
      "unanswered",
      "recipient gives its kind under gdpr and leaves strict unanswered: add strict",
    ],
    [
      "an otherwise for it",
      "named",
      "restForIt",
      `recipient gives its kind under gdpr and otherwise, and leaves strict unanswered, while ${ONLY}: add strict in place of otherwise`,
    ],
    [
      "an otherwise beside no law",
      "named",
      "restAlone",
      `recipient gives otherwise for its kind and names no law, while ${ONLY}: give one per law, { gdpr: …, strict: … } or { strict: …, otherwise: … }`,
    ],
    [
      "a word it does not admit",
      "named",
      "notItsWord",
      'recipient gives its kind "processor" under strict, which strict does not admit',
    ],
    [
      "one that leaves it and another unanswered",
      "namedOfThree",
      "unanswered",
      "recipient gives its kind under gdpr and leaves fadp and strict unanswered: add fadp and strict, or otherwise for the laws not named but strict",
    ],
    [
      "an otherwise for it and another",
      "namedOfThree",
      "restForIt",
      `recipient gives its kind under gdpr and otherwise, and leaves strict unanswered, while ${ONLY}: add strict`,
    ],
  ] as const)("refuses %s", (_, project, name, sentence) => {
    expect(said(project, name)).toHaveLength(1);
    expect(said(project, `${name}Checked`)).toEqual(
      checked(`Implementation customer.mailer.${name}: ${sentence}`),
    );
  });

  it("says what to write where it is declared, and quotes the word as the module writes it", () => {
    expect(said("named", "alone")).toEqual([
      `Type '"third-party"' is not assignable to type 'UnderSeveralLaws<["gdpr", "strict"], "kind", never, "strict reads one under its own name only: give a recipient's kind per law, { gdpr: …, strict: … } or { strict: …, otherwise: … }">'.`,
    ]);
    expect(said("named", "aloneTyped")).toEqual(said("named", "aloneChecked"));
  });

  it("takes its kind by its name, and alone where the app is under it alone", () => {
    const refused = (project: keyof typeof PROJECTS) =>
      [...(errors.get(project)?.keys() ?? [])].filter((name) => !name.endsWith("Checked")).sort();
    expect(refused("named")).toEqual([
      "alone",
      "aloneTyped",
      "notItsWord",
      "restAlone",
      "restForIt",
      "unanswered",
    ]);
    expect(refused("namedOfThree")).toEqual(["restForIt", "unanswered"]);
    expect(refused("namedAlone")).toEqual(["other"]);
  });
});

describe("what the compiler says of a recipient under the CCPA", () => {
  const UNSOLD =
    "Bounda does not admit selling or sharing personal data under ccpa: it has no way yet for a person to opt out of it (section 1798.120)";

  it("takes who it is to the business wherever it is, alone and under its name", () => {
    for (const name of ["given", "third", "abroad"]) {
      expect(said("ccpa", name), name).toBeUndefined();
      expect(said("ccpa", `${name}Checked`), name).toBeUndefined();
    }
    expect(said("gdprAndCcpa", "each")).toBeUndefined();
    expect(said("gdprAndCcpa", "eachChecked")).toBeUndefined();
  });

  it.each([
    ["ccpa", "sold", `recipient gives its kind "sale", and ${UNSOLD}`],
    ["ccpa", "shared", `recipient gives its kind "sharing", and ${UNSOLD}`],
    ["gdprAndCcpa", "sold", `recipient gives its kind "sale", and ${UNSOLD}`],
    [
      "ccpa",
      "kind",
      "recipient does not say who receives the data; type it with satisfies Port.Recipient",
    ],
    ["ccpa", "safeguard", "ccpa takes no safeguard in US, so recipient takes none: remove it"],
    [
      "gdprAndCcpa",
      "alone",
      'recipient gives its kind "processor" alone, while ccpa reads one under its own name only: give one per law, { gdpr: …, ccpa: … } or { ccpa: …, otherwise: … }',
    ],
    [
      "gdprAndCcpa",
      "unanswered",
      "recipient gives its kind under gdpr and leaves ccpa unanswered: add ccpa",
    ],
  ] as const)("refuses, under %s, one %s", (project, name, sentence) => {
    expect(said(project, `${name}Checked`)).toEqual(
      checked(`Implementation customer.mailer.${name}: ${sentence}`),
    );
  });
});
