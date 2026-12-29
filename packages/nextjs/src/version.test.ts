import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { digest } from "./digest.ts";
import { isOnDisk, type ProjectVersion } from "./version.ts";
import type { VersionLoaderContext } from "./version-loader.ts";
import versionLoader from "./version-loader.ts";

const REGISTRY = ".bounda/registry.ts";
const CONFIG = "bounda.config.ts";
const directories: string[] = [];

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

const write = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
};

const project = async (files: Readonly<Record<string, string>>): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "bounda-version-"));
  directories.push(root);
  await write(root, { [REGISTRY]: "", [CONFIG]: "", ...files });
  return root;
};

// Runs the loader as a bundler does, resolving `@/` to the root, and any other path as written.
const load = async (root: string) => {
  const watched: string[] = [];
  const asked: string[] = [];
  const context: VersionLoaderContext = {
    resourcePath: join(root, REGISTRY),
    getOptions: () => ({ config: join(root, CONFIG) }),
    getResolve:
      ({ dependencyType }) =>
      async (directory, specifier) => {
        expect(dependencyType).toBe("esm");
        asked.push(specifier);
        if (specifier === "ignored") return false;
        const path = specifier.startsWith("@/")
          ? join(root, specifier.slice(2))
          : specifier.startsWith(".")
            ? resolve(directory, specifier)
            : join(root, "node_modules", specifier, "index.ts");
        await readFile(path);
        return path;
      },
    addDependency: (path) => watched.push(path.slice(root.length + 1).replaceAll("\\", "/")),
  };
  const source = await readFile(join(root, REGISTRY), "utf8");
  const output = await versionLoader.call(context);
  const [, version = ""] = /^export const version = (.*);$/m.exec(output) ?? [];
  return {
    output,
    source,
    asked,
    watched: watched.sort(),
    version: JSON.parse(version) as ProjectVersion,
  };
};

// Whether `files` changes the version, and so what `isOnDisk` says of the one before.
const changes = async (root: string, files: Readonly<Record<string, string>>): Promise<boolean> => {
  const { version } = await load(root);
  expect(await isOnDisk(version)).toBe(true);
  await write(root, files);
  const changed = JSON.stringify((await load(root)).version) !== JSON.stringify(version);
  expect(await isOnDisk(version)).toBe(!changed);
  return changed;
};

describe("the version of a project's modules", () => {
  it("follows every way of importing a module, however far, and has the bundler watch each", async () => {
    const root = await project({
      [REGISTRY]:
        'import type { Registry } from "@bounda-dev/core";\nimport * as a from "../domain/a.ts";',
      [CONFIG]:
        'import "./lib/effect.ts";\nexport default async () => import(/* why */ "./lib/late.ts");',
      "domain/a.ts":
        'import { b } from "@/lib/b.ts";\nexport { c } from "../lib/c.mts";\nimport t from "./t.txt";',
      "domain/t.txt": 'import "./untouched.ts"',
      "domain/untouched.ts": "",
      "lib/b.ts": "import a from '../domain/a.ts';\nconst d = require(`./d.cjs`);",
      "lib/c.mts": "",
      "lib/d.cjs": "",
      "lib/effect.ts": "",
      "lib/late.ts": "",
      "lib/unused.ts": "",
    });
    const { watched, output, source, version } = await load(root);
    expect(watched).toEqual([
      ".bounda/registry.ts",
      "bounda.config.ts",
      "domain/a.ts",
      "domain/t.txt",
      "lib/b.ts",
      "lib/c.mts",
      "lib/d.cjs",
      "lib/effect.ts",
      "lib/late.ts",
    ]);
    expect(output.startsWith(`${source}\n`)).toBe(true);
    expect(version.complete).toBe(true);
    expect(version.files).toContainEqual([join(root, REGISTRY), digest(source)]);
    expect((await load(root)).version).toEqual(version);
    expect(await changes(root, { "lib/unused.ts": "1" })).toBe(false);
    expect(await changes(root, { "lib/d.cjs": "1" })).toBe(true);
    expect(await changes(root, { [CONFIG]: "" })).toBe(true);
    expect(await changes(root, { [REGISTRY]: "" })).toBe(true);
    await rm(join(root, REGISTRY));
    expect(await isOnDisk(version)).toBe(false);
  });

  it("follows no import in a comment, and reads a string with slashes whole", async () => {
    const root = await project({
      [CONFIG]: '// import "./gone.ts"\nconst url = "https://a";\nimport "./kept.ts";',
      "gone.ts": "",
      "kept.ts": "",
    });
    const { asked, watched } = await load(root);
    expect(asked).toEqual(["./kept.ts"]);
    expect(watched).toContain("kept.ts");
  });

  it.each([
    ["await import(`./storage/$" + "{name}.ts`)", false],
    ["await import(/* which */ name)", false],
    ["await import(name) // which", false],
    ['await import("./storage/" + name)', false],
    ['await import("./storage/".concat(name))', false],
    ['await import(// one of them\n"./storage/" + name)', false],
    ['import.meta.glob("./storage/*.ts")', false],
    ["require(name)", false],
    ['require.context("./storage")', false],
    ["await import(`./storage/sqlite.ts`)", true],
    ['await import("./storage/sqlite.ts", { with: {} })', true],
    ["// the import (see the docs)\n/* import(name) */", true],
    ["throw new Error('no import (yet)')", true],
    ["csv.import(rows)", true],
    ["const csv = { import(rows: Rows): void { rows.read() } }", true],
    ['await import(/* why */ "./storage/sqlite.ts")', true],
  ])("says whether it knows every file %s reaches: %s", async (code, complete) => {
    const root = await project({ [CONFIG]: code });
    expect((await load(root)).version.complete).toBe(complete);
  });

  it("leaves out what is only a type, and what the generator writes", async () => {
    const root = await project({
      [CONFIG]: [
        'import type { A } from "./types.ts";',
        'export type { B } from "./types.ts";',
        'import type * as C from "./types.ts";',
        'import { command } from "./+types/config.ts";',
        "export type Local = string",
        'export * from "./kept.ts"',
        'import type from "./named-type.ts";',
      ].join("\n"),
      "types.ts": "",
      "+types/config.ts": "",
      "kept.ts": "",
      "named-type.ts": "",
    });
    expect((await load(root)).watched).toEqual([
      ".bounda/registry.ts",
      "bounda.config.ts",
      "kept.ts",
      "named-type.ts",
    ]);
  });

  it("does not look into what is installed, and does into what the workspace links", async () => {
    const root = await project({
      [CONFIG]:
        'import "node:fs";\nimport "zod/v4";\nimport "@acme/ui/button";\nimport "@acme/domain";',
      "node_modules/zod/index.ts": "",
      "node_modules/@acme/ui/index.ts": "",
      "packages/domain/index.ts": "",
    });
    await symlink(
      join(root, "packages/domain"),
      join(root, "node_modules/@acme/domain"),
      "junction",
    );
    const { asked, watched } = await load(root);
    expect(asked).toEqual(["@acme/domain"]);
    expect(watched).toContain("node_modules/@acme/domain/index.ts");
  });

  it("goes on without what the bundler finds no file for, or leaves out", async () => {
    const root = await project({ [CONFIG]: 'import "./missing.ts";\nimport "ignored";' });
    expect((await load(root)).watched).toEqual([".bounda/registry.ts", "bounda.config.ts"]);
    await write(root, { "missing.ts": "" });
    expect((await load(root)).watched).toContain("missing.ts");
  });
});
