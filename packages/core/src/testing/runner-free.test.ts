import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const RUNNERS = [
  /^vitest(\/|$)/,
  /^@vitest\//,
  /^jest(\/|$)/,
  /^@jest\//,
  /^mocha$/,
  /^node:test$/,
];

const SPECIFIERS = [
  /(?:^|[\s;}])(?:import|export)\s[^;]*?\sfrom\s*["']([^"']+)["']/gs,
  /(?:^|[\s;}])import\s*["']([^"']+)["']/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
];

const specifiersOf = (source: string): string[] =>
  SPECIFIERS.flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[1] ?? ""));

// Every package a module imports, through each module of this package it reaches.
const packagesReached = (entry: string): Map<string, string> => {
  const reached = new Map<string, string>();
  const seen = new Set<string>();
  const pending = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const specifier of specifiersOf(readFileSync(file, "utf8"))) {
      if (specifier.startsWith(".")) pending.push(resolve(dirname(file), specifier));
      else if (!reached.has(specifier)) reached.set(specifier, file);
    }
  }
  return reached;
};

const here = import.meta.dirname;
const helpers = readdirSync(here).filter(
  (name) => /^expect-.+\.ts$/.test(name) && !name.endsWith(".test.ts"),
);

describe("the test helpers", () => {
  it("are read from every expect-*.ts, so a new one is checked too", () => {
    expect(helpers.toSorted()).toEqual([
      "expect-forgotten.ts",
      "expect-redacted.ts",
      "expect-restricted.ts",
    ]);
  });

  it.each([...helpers, "index.ts", "witness.ts"])(
    "import no test runner from %s, nor from anything it reaches, so they run in any",
    (name) => {
      const runners = [...packagesReached(join(here, name))].filter(([specifier]) =>
        RUNNERS.some((runner) => runner.test(specifier)),
      );
      expect(runners).toEqual([]);
    },
  );

  it("follow every module they reach, down to the packages those import", () => {
    const reached = packagesReached(join(here, "index.ts"));
    expect(reached.has("zod")).toBe(true);
  });

  it("would find a test runner imported in any way a module can", () => {
    expect(
      specifiersOf(
        [
          'import { expect } from "vitest";',
          "import {\n  vi,\n} from '@vitest/spy';",
          'export { it } from "jest";',
          'import "mocha";',
          'const test = await import("node:test");',
          'import type { Mock } from "vitest/browser";',
        ].join("\n"),
      ),
    ).toEqual(["vitest", "@vitest/spy", "jest", "vitest/browser", "mocha", "node:test"]);
  });
});
