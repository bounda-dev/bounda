import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const source = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

// A law Bounda does not admit, which only the second project is under, beside the GDPR: what it
// says shares no field with what the GDPR does.
const SECOND = `
import type {} from "@bounda-dev/core/law";
import type {} from "@bounda-dev/core/law-statements";
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies { readonly second: { readonly basis: "consent" } }
}
declare module "@bounda-dev/core/law-statements" {
  interface LawStatements {
    readonly second: {
      readonly category: { readonly sensitive: boolean };
      readonly decision: { readonly review: "person" };
      readonly recipient: { readonly role: "contractor" };
      readonly recipientCategory: { readonly sold: boolean };
      readonly store: { readonly abroad: boolean };
      readonly export: { readonly complaints: readonly string[] };
      readonly record: { readonly schedule: number };
    };
  }
}
declare module "@bounda-dev/core/register" {
  interface Register { readonly laws: ["gdpr", "second"] }
}
`;

const SUBJECTS = [
  "category",
  "decision",
  "recipient",
  "recipientCategory",
  "store",
  "export",
  "record",
] as const;

// Each line asks the compiler to take the statements for a number, which it refuses by printing
// what they are.
const DECLARED = [
  'import type { AppLawStatements } from "@bounda-dev/core/law-statements";',
  'import type { RecipientLaws } from "@bounda-dev/core/recipient";',
  ...SUBJECTS.map(
    (subject) =>
      `export const _${subject}: number = undefined as unknown as AppLawStatements<"${subject}">;`,
  ),
  "export const _kept: number = undefined as unknown as Required<RecipientLaws>[keyof RecipientLaws];",
];

const PROJECTS = {
  one: { "declared.ts": DECLARED.join("\n") },
  two: { "second.ts": SECOND, "declared.ts": DECLARED.join("\n") },
} as const;

// What the compiler says each statement is, by project and by the name its line declares.
const printed = new Map<string, Readonly<Record<string, string>>>();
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
  directory = await mkdtemp(join(tmpdir(), "bounda-law-statements-"));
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
              "@bounda-dev/core/law": [source("law.ts")],
              "@bounda-dev/core/law-statements": [source("law-statements.ts")],
              "@bounda-dev/core/recipient": [source("recipient.ts")],
              "@bounda-dev/core/register": [source("../register/index.ts")],
            },
          },
          include: Object.keys(files),
        }),
      );
      const output = await compile(join(root, "tsconfig.json"));
      const said = output.matchAll(
        /declared\.ts\((\d+),\d+\): error TS\d+: Type '(.*)' is not assignable to type 'number'\./g,
      );
      printed.set(
        project,
        Object.fromEntries(
          [...said].map(([, row, type = ""]) => [
            /^export const _(\w+)/.exec(DECLARED[Number(row) - 1] ?? "")?.[1] ?? "",
            type,
          ]),
        ),
      );
    }),
  );
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

describe("what the laws an app is under say, as an app reads it", () => {
  it("is under the GDPR alone the GDPR's own types, spelled out", () => {
    expect(printed.get("one")).toEqual({
      category: "{ readonly gdpr: GdprCategory; }",
      decision: "{ readonly gdpr: GdprAutomatedDecision; }",
      recipient: "{ readonly gdpr: GdprRecipient; }",
      recipientCategory: "{ readonly gdpr: GdprRecipientCategory; }",
      store: "{ readonly gdpr: GdprStore; }",
      export: "{ readonly gdpr: GdprExport; }",
      record: "{ readonly gdpr: GdprRecord; }",
      kept: "CcpaRecipient | FadpRecipient | GdprRecipient | LgpdRecipient | UkGdprRecipient",
    });
  });

  it("is under two laws each one's own types, by its name, none of them certain: a tenant may be under one alone", () => {
    expect(printed.get("two")).toEqual({
      category:
        "{ readonly gdpr?: GdprCategory; readonly second?: { readonly sensitive: boolean; }; }",
      decision:
        '{ readonly gdpr?: GdprAutomatedDecision; readonly second?: { readonly review: "person"; }; }',
      recipient:
        '{ readonly gdpr?: GdprRecipient; readonly second?: { readonly role: "contractor"; }; }',
      recipientCategory:
        "{ readonly gdpr?: GdprRecipientCategory; readonly second?: { readonly sold: boolean; }; }",
      store: "{ readonly gdpr?: GdprStore; readonly second?: { readonly abroad: boolean; }; }",
      export:
        "{ readonly gdpr?: GdprExport; readonly second?: { readonly complaints: readonly string[]; }; }",
      record: "{ readonly gdpr?: GdprRecord; readonly second?: { readonly schedule: number; }; }",
      kept: 'CcpaRecipient | FadpRecipient | GdprRecipient | LgpdRecipient | UkGdprRecipient | { readonly role: "contractor"; }',
    });
  });
});
