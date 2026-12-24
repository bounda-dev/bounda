import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// A client's two calls, as `BoundaClient` declares them.
const HEAD = `
import type { PersonalDataExportAsk } from "@bounda-dev/core/export";
declare const client: {
  exportPersonalData(personId: string, ...options: PersonalDataExportAsk): Promise<void>;
};
`;

const cases = (asked: Readonly<Record<string, string>>): string =>
  [
    HEAD,
    ...Object.entries(asked).map(
      ([name, args]) => `export const ${name} = client.exportPersonalData(${args});`,
    ),
  ].join("\n");

const UNDER_ONE = {
  unasked: '"ana"',
  noOptions: '"ana", {}',
  withheld: '"ana", { includeWithheld: true }',
  itsLaw: '"ana", { laws: ["gdpr"] }',
  noLaw: '"ana", { laws: [] }',
  notUnder: '"ana", { laws: ["second"] }',
  twice: '"ana", { laws: ["gdpr", "gdpr"] }',
};

const UNDER_TWO = {
  one: '"ana", { laws: ["gdpr"] }',
  theOther: '"ana", { laws: ["second"], includeWithheld: true }',
  both: '"ana", { laws: ["gdpr", "second"] }',
  inAnyOrder: '"ana", { laws: ["second", "gdpr"] }',
  unasked: '"ana"',
  noLaws: '"ana", { includeWithheld: true }',
  noLaw: '"ana", { laws: [] }',
  notUnder: '"ana", { laws: ["gdpr", "third"] }',
  twice: '"ana", { laws: ["gdpr", "gdpr"] }',
};

const PROJECTS = {
  one: { "declared.ts": cases(UNDER_ONE) },
  two: { "second.ts": SECOND, "declared.ts": cases(UNDER_TWO) },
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
            declaration: false,
            paths: {
              "@bounda-dev/core": [source("../../modules/personal-data.ts")],
              "@bounda-dev/core/export": [source("export.ts")],
              "@bounda-dev/core/law": [source("../../modules/law.ts")],
              "@bounda-dev/core/register": [source("../../register/index.ts")],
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
  it("takes it without options, as before laws, and with its law named", () => {
    expect(refused("one")).toEqual(["noLaw", "notUnder", "twice"]);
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
});

describe("what the compiler says of an export asked under two laws", () => {
  it("takes it under one of them, the other or both, in any order", () => {
    expect(refused("two")).toEqual(["noLaw", "noLaws", "notUnder", "twice", "unasked"]);
  });

  it("refuses one asked under none, and names the options that carry the laws where it is given others", () => {
    expect(said("two", "unasked")).toEqual(["Expected 2 arguments, but got 1."]);
    expect(said("two", "noLaws")).toEqual([
      "Property 'laws' is missing in type '{ includeWithheld: true; }' but required in type 'PersonalDataExportUnderSeveralLaws'.",
    ]);
  });

  it("refuses laws that name none, one the app is not under or one twice", () => {
    expect(said("two", "noLaw")?.[0]).toBe(
      "Type '[]' is not assignable to type 'PersonalDataExportLaws'.",
    );
    expect(said("two", "notUnder")).toEqual([
      'Type \'"third"\' is not assignable to type \'"gdpr" | "second" | undefined\'.',
    ]);
    expect(said("two", "twice")?.[0]).toBe(
      "Type '[\"gdpr\", \"gdpr\"]' is not assignable to type 'PersonalDataExportLaws'.",
    );
  });
});
