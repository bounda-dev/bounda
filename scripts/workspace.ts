import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Unit } from "./affected.ts";

interface Manifest {
  readonly name: string;
  readonly private?: boolean;
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
}

// What the manifests do not say. create-bounda's end-to-end test installs every published
// package's tarball into the projects it scaffolds; the tests of core and create-bounda read pages
// and assets of the docs, and those of create-bounda the app code of the front page and the example
// it comes from.
const TESTS_INSTALL_EVERY_PUBLISHED_PACKAGE = ["create-bounda"];
const READ_BY: Readonly<Record<string, readonly string[]>> = {
  docs: ["@bounda-dev/core", "create-bounda"],
  "examples/storefront": ["create-bounda"],
  "examples/onboarding": ["create-bounda"],
};

const git = (root: string, args: readonly string[]): string =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

const projectOf = (root: string, dir: string): string | undefined => {
  const config = join(root, dir, "vitest.config.ts");
  if (!existsSync(config)) return undefined;
  return /\bname:\s*"([^"]+)"/.exec(readFileSync(config, "utf8"))?.[1];
};

export interface ReadUnitsFunction {
  (root: string): readonly Unit[];
}

export const readUnits: ReadUnitsFunction = (root) => {
  const dirs = ["packages", "examples"].flatMap((parent) =>
    readdirSync(join(root, parent))
      .map((name) => `${parent}/${name}`)
      .filter((dir) => existsSync(join(root, dir, "package.json"))),
  );
  const manifests = new Map(
    [...dirs, "docs", "benchmarks"].map((dir) => [
      dir,
      JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")) as Manifest,
    ]),
  );
  const names = new Set([...manifests.values()].map(({ name }) => name));
  const published = [...manifests.entries()]
    .filter(([dir, manifest]) => dir.startsWith("packages/") && manifest.private !== true)
    .map(([, { name }]) => name);
  const units = [...manifests.entries()].map(([dir, manifest]): Unit => {
    const declared = Object.keys({
      ...manifest.dependencies,
      ...manifest.devDependencies,
      ...manifest.peerDependencies,
    }).filter((name) => names.has(name));
    const installed = TESTS_INSTALL_EVERY_PUBLISHED_PACKAGE.includes(manifest.name)
      ? published.filter((name) => name !== manifest.name)
      : [];
    const project = projectOf(root, dir);
    return {
      dir,
      name: manifest.name,
      ...(project === undefined ? {} : { project }),
      dependsOn: [...new Set([...declared, ...installed])],
      readBy: READ_BY[dir] ?? [],
    };
  });
  return [
    ...units,
    {
      dir: ".github/scripts",
      name: "ci-scripts",
      project: "ci-scripts",
      dependsOn: [],
      readBy: [],
    },
    { dir: "README.md", name: "front-page", dependsOn: [], readBy: ["create-bounda"] },
  ];
};

export interface ChangedFilesFunction {
  // The files changed since the commit `base` and this branch last shared, committed or not, and
  // those not yet tracked; undefined when they share none.
  (root: string, base: string): readonly string[] | undefined;
}

export const changedFiles: ChangedFilesFunction = (root, base) => {
  let fork: string;
  try {
    fork = git(root, ["merge-base", base, "HEAD"]).trim();
  } catch {
    return undefined;
  }
  const lines = (text: string): string[] => text.split("\n").filter((line) => line !== "");
  return [
    ...new Set([
      ...lines(git(root, ["diff", "--name-only", "--no-renames", fork])),
      ...lines(git(root, ["ls-files", "--others", "--exclude-standard", "--full-name"])),
    ]),
  ];
};
