import { globSync, readFileSync } from "node:fs";
import { join, matchesGlob } from "node:path";

export interface SourceFile {
  readonly path: string;
  readonly source: string;
}

export interface SharesFilesFunction {
  (directory: string): boolean;
}

// Whether the package's Stryker runner is the repository's own, which tests of a file only the
// part a shard is given. Under Stryker's, each shard would test the whole of it.
export const sharesFiles: SharesFilesFunction = (directory) => {
  const { plugins = [] } = JSON.parse(
    readFileSync(join(directory, "stryker.config.json"), "utf8"),
  ) as { readonly plugins?: readonly string[] };
  return plugins.some((plugin) => plugin.endsWith("scripts/stryker/runner.ts"));
};

export interface MutateFilesFunction {
  (directory: string): readonly string[];
}

// The files a package's Stryker `mutate` patterns select, relative to the package, as Stryker
// names them in its report.
export const mutateFiles: MutateFilesFunction = (directory) => {
  const { mutate } = JSON.parse(readFileSync(join(directory, "stryker.config.json"), "utf8")) as {
    readonly mutate: readonly string[];
  };
  const excluded = mutate
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => pattern.slice(1));
  return globSync(
    mutate.filter((pattern) => !pattern.startsWith("!")),
    { cwd: directory },
  )
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => !excluded.some((pattern) => matchesGlob(file, pattern)))
    .sort();
};
