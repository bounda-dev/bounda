import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const source = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

// A law Bounda does not admit, which only the second project is under, beside the GDPR.
const SECOND = `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {
    readonly second: { readonly kind: "service-provider" | "third-party" };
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

// A client's two calls, as `BoundaClient` declares them, the check that reads an export, and the
// app's laws as its code may hold them: read, as `privacyLawsOf` answers them.
const HEAD = `
import type { PersonalDataExportAsk } from "@bounda-dev/core/export";
import type { PersonalDataLaws, PrivacyLaw } from "@bounda-dev/core/law";
import type { TenantLaws } from "@bounda-dev/core/config";
import type { ExpectRestrictedFunction } from "@bounda-dev/core/testing";
declare const tenants: TenantLaws;
declare const read: readonly PrivacyLaw[];
declare const client: {
  exportPersonalData(personId: string, ...options: PersonalDataExportAsk): Promise<void>;
};
declare const expectRestricted: ExpectRestrictedFunction;
declare const app: Parameters<ExpectRestrictedFunction>[0];
`;

// `declared` is the list `bounda.personal-data.ts` exports as `laws`.
const cases = (
  declared: string,
  asked: Readonly<Record<string, string>>,
  checked: Readonly<Record<string, string>>,
): string =>
  [
    HEAD,
    `const declared = ${declared} satisfies PersonalDataLaws;`,
    ...Object.entries(asked).map(
      ([name, args]) => `export const ${name} = client.exportPersonalData(${args});`,
    ),
    ...Object.entries(checked).map(
      ([name, args]) => `export const ${name} = expectRestricted(app, ${args});`,
    ),
  ].join("\n");

const UNDER_ONE = {
  unasked: '"ana"',
  noOptions: '"ana", {}',
  withheld: '"ana", { includeWithheld: true }',
  itsLaw: '"ana", { laws: ["gdpr"] }',
  asDeclared: '"ana", { laws: declared }',
  noLaw: '"ana", { laws: [] }',
  notUnder: '"ana", { laws: ["second"] }',
  twice: '"ana", { laws: ["gdpr", "gdpr"] }',
  asRead: '"ana", { laws: read }',
};

const UNDER_TWO = {
  one: '"ana", { laws: ["gdpr"] }',
  theOther: '"ana", { laws: ["second"], includeWithheld: true }',
  both: '"ana", { laws: ["gdpr", "second"] }',
  inAnyOrder: '"ana", { laws: ["second", "gdpr"] }',
  asDeclared: '"ana", { laws: declared }',
  unasked: '"ana"',
  noLaws: '"ana", { includeWithheld: true }',
  noLaw: '"ana", { laws: [] }',
  notUnder: '"ana", { laws: ["gdpr", "third"] }',
  twice: '"ana", { laws: ["gdpr", "gdpr"] }',
  asRead: '"ana", { laws: read }',
};

const CHECKED_UNDER_ONE = {
  checkedUnasked: '"ana"',
  checkedPlaces: '"ana", { places: {} }',
  checkedItsLaw: '"ana", { values: [], laws: ["gdpr"] }',
  checkedNotUnder: '"ana", { laws: ["second"] }',
};

const CHECKED_UNDER_TWO = {
  checkedOne: '"ana", { laws: ["second"] }',
  checkedBoth: '"ana", { places: {}, laws: ["second", "gdpr"] }',
  checkedUnasked: '"ana"',
  checkedNoLaws: '"ana", { places: {} }',
  checkedNotUnder: '"ana", { laws: ["third"] }',
};

// What code that holds the laws of an export does with them, under one law, in a project that
// emits declarations: all of it but the last two compiles, and stops if the type gains members
// that say why a list is refused.
const READER = `
import type { PersonalDataExportLaws, PersonalDataExportOptions } from "@bounda-dev/core/export";
import type { PrivacyLaw } from "@bounda-dev/core/law";
declare const asked: PersonalDataExportLaws;
export const first = (options: PersonalDataExportOptions) => options.laws?.[0];
export const copied = (options: PersonalDataExportOptions) => [...(options.laws ?? [])];
export const listed: readonly PrivacyLaw[] = asked;
export const its: "gdpr" = asked[0];
export const mapped: "gdpr"[] = asked.map((law) => law);
export const included: boolean = asked.includes("gdpr");
export const counted: 1 = asked.length;
export const walked = (): "gdpr"[] => { const laws: "gdpr"[] = []; for (const law of asked) laws.push(law); return laws; };
export const beyond = asked[1];
export const anything = (law: any): PersonalDataExportLaws => ["gdpr", "gdpr", law];
`;

// What an export and a record asked under some of the app's laws hold: those laws, and no other.
const NARROWED = `
import type { ExportPersonalData, StreamPersonalData } from "@bounda-dev/core/export";
import type { TenantLaws } from "@bounda-dev/core/config";
import type { PersonalDataInventoryFunction } from "@bounda-dev/core/inventory";
declare const getLaws: () => Promise<TenantLaws>;
declare const exportPersonalData: ExportPersonalData;
declare const streamPersonalData: StreamPersonalData;
declare const inventory: PersonalDataInventoryFunction;
declare const project: Omit<Parameters<PersonalDataInventoryFunction>[0], "laws">;
declare const asked: ["gdpr"] | ["uk-gdpr"];
const uk = await exportPersonalData("ana", { laws: ["uk-gdpr"] });
const both = await exportPersonalData("ana", { laws: ["uk-gdpr", "gdpr"] });
const either = await exportPersonalData("ana", { laws: asked });
const parts = await streamPersonalData("ana", { laws: ["gdpr"] });
const ukRecord = inventory({ ...project, laws: ["uk-gdpr"] });
const record = inventory(project);
export const tenants = await exportPersonalData("ana", { laws: await getLaws() });
export const tenantsNamed = "gdpr" in tenants.laws ? tenants.laws.gdpr : undefined;
export const eachOfThem = async () => { for (const law of await getLaws()) await exportPersonalData("ana", { laws: [law] }); };
export const ukAsked = uk.laws["uk-gdpr"].rights;
export const ukCategory = uk.categories.default?.laws["uk-gdpr"].basis;
export const ukDecision = uk.automatedDecisions[0]?.laws["uk-gdpr"].ground;
export const ukStore = uk.stores[0]?.laws["uk-gdpr"].transfer;
export const bothAsked = [both.laws.gdpr, both.laws["uk-gdpr"]];
export const named = "gdpr" in either.laws ? either.laws.gdpr : either.laws["uk-gdpr"];
export const ukRecorded = [ukRecord.laws["uk-gdpr"].article, ukRecord.categories[0]?.laws["uk-gdpr"].basis];
export const recorded = [record.laws.gdpr?.article, record.laws["uk-gdpr"]?.article];
export const headers = async () => { for await (const part of parts) if (part.kind === "header") return part.header.laws.gdpr; };
export const notAsked = uk.laws.gdpr;
export const notAskedCategory = uk.categories.default?.laws.gdpr;
export const notAskedDecision = uk.automatedDecisions[0]?.laws.gdpr;
export const notAskedStore = uk.stores[0]?.laws.gdpr;
export const notKnown = either.laws.gdpr;
export const notRecorded = ukRecord.laws.gdpr;
export const notEveryTenants = record.laws.gdpr.article;
export const notEveryTenantsCategory = record.categories[0]?.laws["uk-gdpr"].basis;
export const notRecordedCategory = ukRecord.categories[0]?.laws.gdpr;
export const notStreamed = async () => { for await (const part of parts) if (part.kind === "header") return part.header.laws["uk-gdpr"]; };
`;

const GDPR_AND_UK = `
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/register" {
  interface Register {
    readonly laws: ["gdpr", "uk-gdpr"];
  }
}
`;

// The second law with its export asked under it alone, beside the GDPR and the British law.
const ALONE = SECOND.replace(
  "readonly second: { readonly kind:",
  "readonly second: { readonly exportedAlone: true; readonly kind:",
).replace('["gdpr", "second"]', '["gdpr", "uk-gdpr", "second"]');

const UNDER_THREE = {
  one: '"ana", { laws: ["gdpr"] }',
  others: '"ana", { laws: ["uk-gdpr", "gdpr"] }',
  alone: '"ana", { laws: ["second"] }',
  together: '"ana", { laws: ["second", "gdpr"] }',
  togetherLast: '"ana", { laws: ["gdpr", "second"] }',
  all: '"ana", { laws: ["gdpr", "uk-gdpr", "second"] }',
  aloneTwice: '"ana", { laws: ["second", "second"] }',
  allOfThem: '"ana", { laws: tenants }',
  eachOfThem: '"ana", { laws: [tenants[0]] }',
};

const PROJECTS = {
  alone: {
    "second.ts": ALONE,
    "declared.ts": cases('["gdpr", "uk-gdpr", "second"]', UNDER_THREE, {}),
  },
  narrowed: { "laws.ts": GDPR_AND_UK, "declared.ts": NARROWED },
  one: { "declared.ts": cases('["gdpr"]', UNDER_ONE, CHECKED_UNDER_ONE) },
  two: {
    "second.ts": SECOND,
    "declared.ts": cases('["gdpr", "second"]', UNDER_TWO, CHECKED_UNDER_TWO),
  },
  reader: { "declared.ts": READER },
} as const;

// What the compiler says of each project's `declared.ts`, whole, by the name its line declares.
const errors = new Map<string, Map<string, readonly string[]>>();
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
  directory = await mkdtemp(join(tmpdir(), "bounda-export-errors-"));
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
            declaration: project === "reader",
            paths: {
              "@bounda-dev/core": [source("../../modules/personal-data.ts")],
              "@bounda-dev/core/config": [source("../../config/index.ts")],
              "@bounda-dev/core/export": [source("export.ts")],
              "@bounda-dev/core/inventory": [source("inventory.ts")],
              "@bounda-dev/core/law": [source("../../modules/law.ts")],
              "@bounda-dev/core/register": [source("../../register/index.ts")],
              "@bounda-dev/core/testing": [source("../../testing/expect-restricted.ts")],
            },
          },
          include: Object.keys(files),
        }),
      );
      const lines = (files as Readonly<Record<string, string>>)["declared.ts"]?.split("\n") ?? [];
      const found = new Map<string, readonly string[]>();
      // Each error starts with where it is, the lines that go deeper indented under it.
      for (const error of (await compile(join(root, "tsconfig.json"))).trim().split(/\r?\n(?! )/)) {
        const [first = "", ...deeper] = error.split(/\r?\n/);
        // Core's own sources, which the check brings with it, hold no `Law` for the second one.
        if (/^[^(]+\(\d+,\d+\): error/.test(first) && !first.includes(basename(directory))) {
          continue;
        }
        const [, row, message = first] =
          /declared\.ts\((\d+),\d+\): error TS\d+: (.*)$/.exec(first) ?? [];
        const [, name = first] = /^export const (\w+)/.exec(lines[Number(row) - 1] ?? "") ?? [];
        found.set(name, [message, ...deeper.map((line) => line.trim())]);
      }
      errors.set(project, found);
    }),
  );
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

const refused = (project: keyof typeof PROJECTS): readonly string[] =>
  [...(errors.get(project)?.keys() ?? [])].sort();

const said = (project: keyof typeof PROJECTS, name: string): readonly string[] | undefined =>
  errors.get(project)?.get(name);

describe("what the compiler says of an export asked under the GDPR alone", () => {
  it("takes it without options, as before laws, with its law named and with the laws the app declares", () => {
    expect(refused("one")).toEqual(["asRead", "checkedNotUnder", "noLaw", "notUnder", "twice"]);
  });

  it("takes a check of a restriction without options too, and refuses another law's", () => {
    expect(said("one", "checkedNotUnder")).toEqual([
      "Type '\"second\"' is not assignable to type '\"gdpr\"'.",
    ]);
  });

  it("refuses laws that name none, another law or the law twice", () => {
    expect(said("one", "noLaw")).toEqual([
      "Type '[]' is not assignable to type 'readonly [\"gdpr\"]'.",
      "Source has 0 element(s) but target requires 1.",
    ]);
    expect(said("one", "notUnder")).toEqual([
      "Type '\"second\"' is not assignable to type '\"gdpr\"'.",
    ]);
    // Of the second name: the list holds one.
    expect(said("one", "twice")).toEqual(["Type 'string' is not assignable to type 'undefined'."]);
  });

  it("refuses laws read as a list of any length, as privacyLawsOf answers them", () => {
    expect(said("one", "asRead")).toEqual([
      "Type 'readonly (keyof LawVocabularies)[]' is not assignable to type 'readonly [\"gdpr\"]'.",
      "Target requires 1 element(s) but source may have fewer.",
    ]);
  });
});

describe("what the compiler says of an export asked under two laws", () => {
  it("takes it under one of them, the other or both, in any order, and under those the app declares", () => {
    expect(refused("two")).toEqual([
      "asRead",
      "checkedNoLaws",
      "checkedNotUnder",
      "checkedUnasked",
      "noLaw",
      "noLaws",
      "notUnder",
      "twice",
      "unasked",
    ]);
  });

  it("refuses a check of a restriction that names no law, as it does the export it reads", () => {
    expect(said("two", "checkedUnasked")).toEqual(["Expected 3 arguments, but got 2."]);
    expect(said("two", "checkedNoLaws")).toEqual([
      "Property 'laws' is missing in type '{ places: {}; }' but required in type 'ExpectRestrictedUnderSeveralLaws'.",
    ]);
    expect(said("two", "checkedNotUnder")).toEqual([
      'Type \'"third"\' is not assignable to type \'"gdpr" | "second"\'.',
    ]);
  });

  it("refuses one asked under none, and names the options that carry the laws where it is given others", () => {
    expect(said("two", "unasked")).toEqual(["Expected 2 arguments, but got 1."]);
    expect(said("two", "noLaws")).toEqual([
      "Property 'laws' is missing in type '{ includeWithheld: true; }' but required in type 'PersonalDataExportUnderSeveralLaws<PersonalDataExportLaws>'.",
    ]);
  });

  it("refuses laws that name none, one the app is not under or one twice, in the compiler's own words", () => {
    // Of one of the lists it would take, not the shortest: one law is enough.
    expect(said("two", "noLaw")).toEqual([
      "Type '[]' is not assignable to type 'PersonalDataExportLaws'.",
      "Type '[]' is not assignable to type 'readonly [\"second\", \"gdpr\"]'.",
      "Source has 0 element(s) but target requires 2.",
    ]);
    expect(said("two", "notUnder")).toEqual([
      'Type \'"third"\' is not assignable to type \'"gdpr" | "second" | undefined\'.',
    ]);
    // Of the list its first name alone makes: two laws are taken, each once.
    expect(said("two", "twice")).toEqual([
      "Type '[\"gdpr\", \"gdpr\"]' is not assignable to type 'PersonalDataExportLaws'.",
      'Type \'["gdpr", "gdpr"]\' is not assignable to type \'readonly ["gdpr"]\'.',
      "Source has 2 element(s) but target allows only 1.",
    ]);
  });

  it("refuses laws read as a list of any length", () => {
    expect(said("two", "asRead")?.[0]).toBe(
      "Type 'readonly (keyof LawVocabularies)[]' is not assignable to type 'PersonalDataExportLaws'.",
    );
  });
});

describe("what the compiler says of an export under a law asked for alone", () => {
  it("takes it by itself and the others together, and refuses it beside any", () => {
    expect(refused("alone")).toEqual([
      "all",
      // A tenant may be under the one asked for alone beside another: it is asked law by law.
      "allOfThem",
      "aloneTwice",
      "together",
      "togetherLast",
    ]);
    expect(said("alone", "togetherLast")).toEqual([
      'Type \'"second"\' is not assignable to type \'"gdpr" | "uk-gdpr" | undefined\'.',
    ]);
    expect(said("alone", "together")).toEqual([
      "Type '[\"second\", \"gdpr\"]' is not assignable to type 'PersonalDataExportLaws'.",
      'Type \'["second", "gdpr"]\' is not assignable to type \'readonly ["second"]\'.',
      "Source has 2 element(s) but target allows only 1.",
    ]);
  });
});

describe("what code that holds the laws of an export does with them", () => {
  it("reads them as a list of the app's laws, and emits declarations that name them", () => {
    expect(refused("reader")).toEqual(["anything", "beyond"]);
  });

  it("is refused a law past the app's, and a list with one twice whatever follows", () => {
    expect(said("reader", "beyond")).toEqual([
      "Tuple type 'readonly [\"gdpr\"]' of length '1' has no element at index '1'.",
    ]);
    expect(said("reader", "anything")).toEqual([
      "Type '[\"gdpr\", string, any]' is not assignable to type 'readonly [\"gdpr\"]'.",
      "Source has 3 element(s) but target allows only 1.",
    ]);
  });
});

describe("an export and a record asked under some of the app's laws", () => {
  it("hold in their types what those laws say, and are refused the others'", () => {
    expect(refused("narrowed")).toEqual([
      "notAsked",
      "notAskedCategory",
      "notAskedDecision",
      "notAskedStore",
      "notEveryTenants",
      "notEveryTenantsCategory",
      "notKnown",
      "notRecorded",
      "notRecordedCategory",
      "notStreamed",
    ]);
    // Under every law of the app's no one says which of them the tenant is under.
    expect(said("narrowed", "notEveryTenants")).toEqual([
      "'record.laws.gdpr' is possibly 'undefined'.",
    ]);
    expect(said("narrowed", "notAsked")?.[0]).toMatch(/^Property 'gdpr' does not exist on type /);
  });
});
