import { execFile } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// Stryker itself on a package of three functions, through the runner. What the runner stands on, how
// Stryker's own keeps Vitest and how Vitest ends a run, no type promises: this run is where an
// upgrade of either that changes it fails.

interface Mutant {
  readonly location: { readonly start: { readonly line: number } };
  readonly replacement: string;
  readonly status: string;
  readonly statusReason?: string;
  readonly duration?: number;
}

const stryker = join(
  dirname(createRequire(import.meta.url).resolve("@stryker-mutator/core/package.json")),
  "bin",
  "stryker.js",
);
// Stryker's run is a Vitest run of its own: it must not take itself for this one.
const env = Object.fromEntries(
  Object.entries(process.env).filter(([name]) => !name.startsWith("VITEST")),
);

// The mutants of `spinUnless` never pass through the loop they leave without an end, so Stryker's
// limit on how often a mutant is hit does not see them.
const SOURCE = `export const add = (a: number, b: number): number => a + b;
export const spinUnless = async (n: number): Promise<number> => {
  const done = n === 1;
  await spin(done);
  return n;
};
export const double = (n: number): number => n * 2;
// Stryker disable all
const spin = async (done: boolean): Promise<void> => {
  while (!done) await Promise.resolve();
};
`;

// Passes in the initial run only beside the other file, which waits for this one too.
const meeting = (name: string, other: string, test: string): string => `
import { existsSync, writeFileSync } from "node:fs";
import { expect, inject, it } from "vitest";
import { add, double, spinUnless } from "../src/math.ts";

it("${name} meets ${other}", async () => {
  if (inject("mode") !== "dry-run") return;
  writeFileSync("${name}.here", "");
  await expect.poll(() => existsSync("${other}.here"), { timeout: 20_000 }).toBe(true);
}, 30_000);
${test}
`;

const LIMIT_MS = 120_000;

let root = "";
let mutants: readonly Mutant[] = [];

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "bounda-stryker-")));
  symlinkSync(
    join(import.meta.dirname, "..", "..", "node_modules"),
    join(root, "node_modules"),
    "junction",
  );
  for (const directory of ["src", "test"]) mkdirSync(join(root, directory));
  const write = (path: string, content: string): void => writeFileSync(join(root, path), content);
  write("src/math.ts", SOURCE);
  write(
    "test/one.spec.ts",
    meeting(
      "one",
      "two",
      `it("adds", () => expect(add(1, 2)).toBe(3));
it("ends", async () => expect(await spinUnless(1)).toBe(1));`,
    ),
  );
  write(
    "test/two.spec.ts",
    meeting("two", "one", `it("doubles", () => expect(double(3)).toBe(6));`),
  );
  write(
    "vitest.config.ts",
    `import { defineConfig } from "vitest/config";

export default defineConfig({
  test: { include: ["test/*.spec.ts"], testTimeout: 1000, hookTimeout: 1000 },
});
`,
  );
  write(
    "stryker.config.json",
    JSON.stringify({
      testRunner: "vitest",
      plugins: [join(import.meta.dirname, "runner.ts")],
      mutate: ["src/**/*.ts"],
      reporters: ["json"],
      tempDirName: ".stryker-tmp",
      inPlace: true,
      // One runner for every mutant: those after a blocked one run on what it left.
      concurrency: 1,
      timeoutMS: LIMIT_MS,
    }),
  );
  await new Promise<void>((resolve, reject) => {
    execFile(process.execPath, [stryker, "run"], { cwd: root, env }, (error, stdout, stderr) => {
      if (error === null) resolve();
      else reject(new Error(`${error.message}\n${stdout}${stderr}`));
    });
  });
  const report = JSON.parse(readFileSync(join(root, "reports/mutation/mutation.json"), "utf8")) as {
    readonly files: Readonly<Record<string, { readonly mutants: readonly Mutant[] }>>;
  };
  mutants = report.files["src/math.ts"]?.mutants ?? [];
}, 180_000);

afterAll(() => {
  if (root !== "") rmSync(root, { recursive: true, force: true });
});

const startingAt = (line: number): readonly Mutant[] =>
  mutants.filter(({ location, status }) => location.start.line === line && status !== "Ignored");

describe("Stryker's Vitest runner", () => {
  // That Stryker went past it at all says the initial run took the two files at once.
  it("tells the verdict of every mutant after an initial run of several workers", () => {
    expect(startingAt(1).map(({ status }) => status)).toEqual(["Killed", "Killed"]);
  });

  it("takes for a timeout a mutant that blocks its worker, long before Stryker's limit", () => {
    const blocked = startingAt(3).filter(({ status }) => status === "Timeout");
    expect(blocked.map(({ replacement }) => replacement).sort()).toEqual(["false", "n !== 1"]);
    for (const { statusReason, duration } of blocked) {
      expect(statusReason).toContain("Blocked the event loop");
      expect(duration).toBeLessThan(LIMIT_MS / 2);
    }
  });

  it("goes on with the next mutant on the runner that ended a blocked one", () => {
    expect(startingAt(3).filter(({ replacement }) => replacement === "true")).toMatchObject([
      { status: "Survived" },
    ]);
    expect(startingAt(7).map(({ status }) => status)).toEqual(["Killed", "Killed"]);
  });
});
