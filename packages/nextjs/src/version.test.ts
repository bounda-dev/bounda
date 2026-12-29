import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { digest } from "./digest.ts";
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
    getResolve: () => async (directory, specifier) => {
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
  const output = await versionLoader.call(context, source);
  const [, version = ""] = /^export const version = (.*);$/m.exec(output) ?? [];
  return {
    output,
    source,
    asked,
    watched: watched.sort(),
    version: JSON.parse(version) as { readonly registry: string; readonly modules: string },
  };
};

const changes = async (
  root: string,
  files: Readonly<Record<string, string>>,
): Promise<{ readonly registry: boolean; readonly modules: boolean }> => {
  const before = (await load(root)).version;
  await write(root, files);
  const after = (await load(root)).version;
  return {
    registry: before.registry !== after.registry,
    modules: before.modules !== after.modules,
  };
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
    expect(version.registry).toBe(digest(source));
    expect((await load(root)).version).toEqual(version);
    expect(await changes(root, { "lib/d.cjs": "1" })).toEqual({ registry: false, modules: true });
    expect(await changes(root, { [CONFIG]: "" })).toEqual({ registry: false, modules: true });
    expect(await changes(root, { [REGISTRY]: "" })).toEqual({ registry: true, modules: true });
    expect(await changes(root, { "lib/unused.ts": "1" })).toEqual({
      registry: false,
      modules: false,
    });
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
    expect(await changes(root, { "missing.ts": "" })).toEqual({ registry: false, modules: true });
  });
});
