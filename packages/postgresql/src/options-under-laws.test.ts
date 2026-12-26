import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../..");
// With `/` on Windows too, as TypeScript reads a path.
const file = (path: string) => join(REPO, path).replaceAll("\\", "/");
const core = (path: string) => file(`packages/core/src/${path}`);

// A law Bounda does not admit, which the project is under beside the GDPR.
const SECOND = `
import type {} from "@bounda-dev/core";
import type {} from "@bounda-dev/core/law";
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/law" {
  interface LawVocabularies {
    readonly second: {
      readonly transfer: {
        readonly within: "GB";
        readonly adequate: never;
        readonly partial: {};
        readonly safeguard: "treaty";
        readonly occasional: never;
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

const DECLARED = [
  `import type { PostgresqlOptions } from "${file("packages/postgresql/src/options.ts")}";`,
  'export const each = { url: "postgres://localhost/app", location: "in", safeguard: { gdpr: "certification", second: "treaty" } } satisfies PostgresqlOptions;',
  'export const control = { url: "postgres://localhost/app", location: "in", safeguard: { gdpr: "certification", second: "nope" } } satisfies PostgresqlOptions;',
].join("\n");

let directory: string;
let errors: readonly string[];

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "bounda-postgresql-options-"));
  await writeFile(join(directory, "second.ts"), SECOND);
  await writeFile(join(directory, "declared.ts"), DECLARED);
  // The options read a constant of the SQL both engines share, whose module reads the laws Bounda
  // admits, and those are not the project's.
  await writeFile(join(directory, "sql.ts"), 'export const DEFAULT_TABLE_PREFIX = "bounda_";');
  await writeFile(
    join(directory, "tsconfig.json"),
    JSON.stringify({
      extends: file("tsconfig.base.json"),
      compilerOptions: {
        isolatedDeclarations: false,
        declaration: false,
        rewriteRelativeImportExtensions: false,
        paths: {
          "@bounda-dev/core": [core("modules/personal-data.ts")],
          "@bounda-dev/core/adapter": [core("adapter/adapter-definition.ts")],
          "@bounda-dev/core/adapter/sql": ["./sql.ts"],
          "@bounda-dev/core/law": [core("modules/law.ts")],
          "@bounda-dev/core/register": [core("register/index.ts")],
        },
      },
      include: ["second.ts", "declared.ts"],
    }),
  );
  const output = await new Promise<string>((resolve) => {
    execFile(
      process.execPath,
      [file("node_modules/typescript/bin/tsc"), "--pretty", "false", "-p", directory],
      (_, stdout) => resolve(stdout),
    );
  });
  // Each error starts with where it is, the lines that go deeper indented under it.
  // Core's own sources, which the check brings with it, hold no statement of the second law.
  errors = output
    .split(/\r?\n/)
    .filter((line) => /^\S/.test(line) && line.includes(basename(directory)));
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

it("takes a safeguard per law under two laws, and no word a law does not have", () => {
  expect(errors).toEqual([expect.stringMatching(/declared\.ts\(3,\d+\): error TS/)]);
});
