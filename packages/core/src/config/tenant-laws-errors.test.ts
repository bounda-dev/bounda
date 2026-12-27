import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const REPO = join(import.meta.dirname, "../../../..");
// With `/` on Windows too, as TypeScript reads a path.
const source = (file: string) => join(import.meta.dirname, file).replaceAll("\\", "/");

const under = (laws: string): string => `
import type {} from "@bounda-dev/core/register";
declare module "@bounda-dev/core/register" { interface Register { readonly laws: ${laws} } }
`;

const CASES = `
import type { Config, ProjectConfig, TenantLaws } from "@bounda-dev/core/config";
type Option = NonNullable<NonNullable<Config["runtime"]>["personalData"]>;
declare const input: (config: ProjectConfig) => void;
declare const storage: Config["storage"];
const LAWS: Readonly<Record<string, TenantLaws>> = { "acme-es": ["gdpr"] };
export const one: Option = { laws: ["gdpr"] };
export const table: Option = { laws: LAWS["acme-es"] };
export const byTenant: Option = { laws: ({ tenant }) => LAWS[tenant] };
export const written: Option = { laws: ({ tenant }) => (tenant === "acme-es" ? ["gdpr"] : undefined) };
input(({ tenant }) => ({ storage, runtime: { personalData: { laws: LAWS[tenant] } } }));
input({ storage, runtime: { personalData: { laws: ({ tenant }) => LAWS[tenant] } } });
export const lgpd: Option = { laws: ["lgpd"] };
export const both: Option = { laws: ["lgpd", "gdpr"] };
export const beyond: Option = { laws: ["ccpa"] };
export const none: Option = { laws: [] };
export const twice: Option = { laws: ["gdpr", "gdpr"] };
export const beyondByTenant: Option = { laws: () => ["ccpa"] };
export const beyondInTable: Readonly<Record<string, TenantLaws>> = { "acme-us": ["ccpa"] };
`;

const PROJECTS = {
  one: { "laws.ts": under('["gdpr"]'), "declared.ts": CASES },
  two: { "laws.ts": under('["gdpr", "lgpd"]'), "declared.ts": CASES },
} as const;

// The declarations the compiler refuses in each project, by name.
const refused = new Map<string, readonly string[]>();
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
  directory = await mkdtemp(join(tmpdir(), "bounda-tenant-laws-errors-"));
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
              "@bounda-dev/core/config": [source("index.ts")],
              "@bounda-dev/core/register": [source("../register/index.ts")],
            },
          },
          include: Object.keys(files),
        }),
      );
      const lines = CASES.split("\n");
      const output = await compile(join(root, "tsconfig.json"));
      const rows = [...output.matchAll(/declared\.ts\((\d+),\d+\): error/gm)].map(([, row]) => {
        const line = lines[Number(row) - 1] ?? "";
        return /^export const (\w+)/.exec(line)?.[1] ?? line;
      });
      refused.set(project, [...new Set(rows)]);
    }),
  );
}, 120_000);

afterAll(() => rm(directory, { recursive: true, force: true }));

describe("the laws of a tenant, as the compiler takes them", () => {
  it("are some of the app's in any order, as a list or by tenant, and never none, one twice or another", () => {
    expect(refused.get("two")).toEqual([
      "beyond",
      "none",
      "twice",
      "beyondByTenant",
      "beyondInTable",
    ]);
  });

  it("are, for an app under one law, that one", () => {
    expect(refused.get("one")).toEqual([
      "lgpd",
      "both",
      "beyond",
      "none",
      "twice",
      "beyondByTenant",
      "beyondInTable",
    ]);
  });
});
