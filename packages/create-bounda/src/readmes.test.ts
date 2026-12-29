import { globSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = resolve(import.meta.dirname, "../../..");
const read = (file: string): string => readFileSync(join(ROOT, file), "utf8");

// The projects CI compiles and tests.
const PROJECTS = [
  "packages/create-bounda/template/base",
  "examples/storefront",
  "examples/onboarding",
];

const APP_CODE = /^```ts\n\/\/ ((?:app\/(?:domain|read)|tests)\/\S+)\n([\s\S]*?)^```$/gm;

// No compiler reads a README, so what it shows of an app is text of a file one does read.
describe.each(["README.md", ...globSync("packages/*/README.md", { cwd: ROOT })])("%s", (readme) => {
  const samples = [...read(readme).matchAll(APP_CODE)];

  it.skipIf(samples.length === 0)("shows app code that is in a project CI compiles", () => {
    for (const [, file = "", code = ""] of samples) {
      const sources = PROJECTS.flatMap((project) => globSync(join(project, file), { cwd: ROOT }));
      expect(sources.map(read).join("\n"), `${file} in ${PROJECTS.join(", ")}`).toContain(
        code.trim(),
      );
    }
  });
});

it("finds the app code of the front page", () => {
  expect([...read("README.md").matchAll(APP_CODE)].length).toBeGreaterThan(0);
});
