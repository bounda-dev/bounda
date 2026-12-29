import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { belongsToPnpmWorkspace } from "./pnpm-workspace.ts";

const temporary: string[] = [];

const workspace = async (yaml: string): Promise<string> => {
  const root = await mkdtemp(join(tmpdir(), "create-bounda-workspace-"));
  temporary.push(root);
  await writeFile(join(root, "pnpm-workspace.yaml"), yaml);
  return root;
};

afterAll(async () => {
  await Promise.all(temporary.map((root) => rm(root, { recursive: true, force: true })));
});

describe("belongsToPnpmWorkspace", () => {
  it.each([
    ["a list", "packages:\n  - apps/*\n", "apps/shop", true],
    [
      "a list that is not indented",
      "packages:\n- apps/*\nallowBuilds:\n  x: true\n",
      "apps/shop",
      true,
    ],
    [
      "quotes and comments",
      `packages:\n  # ours\n  - "libs/*" # shared\n\n  - 'apps/*'\n`,
      "apps/shop",
      true,
    ],
    ["an inline list", `packages: ["libs/*", 'apps/*']\n`, "apps/shop", true],
    [
      "an inline list over several lines",
      `packages: [\n  "libs/*",\n  "apps/*",\n]\n`,
      "apps/shop",
      true,
    ],
    ["Windows line endings", "packages:\r\n  - apps/*\r\n", "apps/shop", true],
    ["a path spelled out", "packages:\n  - ./apps/shop/\n", "apps/shop", true],
    ["alternatives", "packages:\n  - '{libs,apps}/*'\n", "apps/shop", true],
    ["one character", "packages:\n  - app?/*\n", "apps/shop", true],
    ["any depth", "packages:\n  - apps/**\n", "apps/web/shop", true],
    ["any depth in the middle", "packages:\n  - '**/shop'\n", "shop", true],
    ["the first alternative", "packages:\n  - '{apps,libs}/*'\n", "apps/shop", true],
    ["alternatives in an inline list", "packages: ['{apps,libs}/*']\n", "apps/shop", true],
    [
      "comments in an inline list",
      "packages: [\n  'libs/*', # a\n  'apps/*', # b\n]\n",
      "apps/shop",
      true,
    ],
    ["a character class", "packages:\n  - apps/[a-z]*\n", "apps/shop", true],
    ["the folder any depth starts from", "packages:\n  - apps/**\n", "apps", true],
    ["a byte order mark", "\uFEFFpackages:\n  - apps/*\n", "apps/shop", true],
    ["a quoted key", `"packages":\n  - apps/*\n`, "apps/shop", true],
    ["an exclusion of any depth", "packages:\n  - apps/*\n  - '!**/shop/**'\n", "apps/shop", false],
    [
      "an exclusion over a hidden folder",
      "packages:\n  - .apps/*\n  - '!**/shop'\n",
      ".apps/shop",
      false,
    ],
    ["a wildcard over a hidden folder", "packages:\n  - '*/*'\n", ".apps/shop", false],
    ["an empty file", "", "apps/shop", false],
    ["a list that is not one", "packages: apps/*\n", "apps/shop", false],
    ["a negated character class", "packages:\n  - apps/[!a]*\n", "apps/shop", true],
    ["an alias nobody defined", "packages:\n  - */*\n", "apps/shop", false],
    ["a file that is not YAML", "packages: [\n", "apps/shop", false],
    ["another folder", "packages:\n  - apps/*\n", "other/shop", false],
    ["a folder further down", "packages:\n  - apps/*\n", "apps/web/shop", false],
    ["a longer name", "packages:\n  - apps/shop\n", "apps/shop-2", false],
    ["a dot that is a dot", "packages:\n  - apps/a.b\n", "apps/axb", false],
    ["an exclusion", "packages:\n  - apps/*\n  - '!apps/shop'\n", "apps/shop", false],
    ["the root alone", "packages:\n  - .\n", "shop", false],
    ["settings and no packages", "allowBuilds:\n  esbuild: true\n", "apps/shop", false],
    ["a list of something else", "packages:\n  - libs/*\nother:\n  - apps/*\n", "apps/shop", false],
  ])("reads %s", async (_, yaml, project, expected) => {
    expect(await belongsToPnpmWorkspace(join(await workspace(yaml), project))).toBe(expected);
  });

  it("asks only the nearest workspace, as pnpm does", async () => {
    const root = await workspace("packages:\n  - '**'\n");
    await mkdir(join(root, "inner"));
    await writeFile(join(root, "inner/pnpm-workspace.yaml"), "allowBuilds: {}\n");
    expect(await belongsToPnpmWorkspace(join(root, "inner/shop"))).toBe(false);
    expect(await belongsToPnpmWorkspace(join(root, "outer/shop"))).toBe(true);
  });

  it("follows a symlink to the workspace the project really is in", async () => {
    const root = await workspace("packages:\n  - apps/*\n");
    const elsewhere = await workspace("");
    await mkdir(join(root, "apps"));
    await symlink(join(root, "apps"), join(elsewhere, "linked"), "junction");
    expect(await belongsToPnpmWorkspace(join(elsewhere, "linked/shop"))).toBe(true);
  });

  it("finds none where there is none", async () => {
    const root = await workspace("");
    await rm(join(root, "pnpm-workspace.yaml"));
    expect(await belongsToPnpmWorkspace(join(root, "shop"))).toBe(false);
  });
});
