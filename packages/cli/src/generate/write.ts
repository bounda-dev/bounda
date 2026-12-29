import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { GeneratedFile } from "./emit/paths.ts";

export interface WriteReport {
  readonly written: readonly string[];
  readonly unchanged: readonly string[];
}

export interface WriteGeneratedFileFunction {
  (path: string, content: string): Promise<"written" | "unchanged">;
}

const GENERATED_SEGMENTS: ReadonlySet<string> = new Set(["+types", ".bounda"]);

export interface IsGeneratedPathFunction {
  (path: string): boolean;
}

export const isGeneratedPath: IsGeneratedPathFunction = (path) => isInGenerated(dirname(path));

export interface IsInGeneratedFunction {
  (path: string): boolean;
}

/**
 * Whether `path` is a generated directory or lies inside one: what a watcher of the project
 * ignores, so the generator's writes never trigger it again.
 */
export const isInGenerated: IsInGeneratedFunction = (path) =>
  path.split(/[\\/]/).some((segment) => GENERATED_SEGMENTS.has(segment));

export interface IsFolderMetadataFunction {
  (name: string): boolean;
}

// What the file manager drops into a folder that is only browsed: it says nothing about modules.
export const isFolderMetadata: IsFolderMetadataFunction = (name) => name === ".DS_Store";

export const writeGeneratedFile: WriteGeneratedFileFunction = async (path, content) => {
  if (!isGeneratedPath(path)) {
    throw new Error(`refusing to write ${path}: only +types and .bounda files are generated`);
  }
  // An unchanged file is not rewritten, so watchers downstream see no spurious change.
  const current = await readFile(path, "utf8").catch(() => null);
  if (current === content) return "unchanged";
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, content);
  return "written";
};

export interface WriteGeneratedFilesFunction {
  (files: readonly GeneratedFile[]): Promise<WriteReport>;
}

export const writeGeneratedFiles: WriteGeneratedFilesFunction = async (files) => {
  const written: string[] = [];
  const unchanged: string[] = [];
  for (const file of files) {
    ((await writeGeneratedFile(file.path, file.content)) === "written" ? written : unchanged).push(
      file.path,
    );
  }
  return { written, unchanged };
};

export interface RemoveOrphansArgs {
  readonly directories: readonly string[];
  readonly keep: ReadonlySet<string>;
}

export interface RemoveOrphansFunction {
  (args: RemoveOrphansArgs): Promise<readonly string[]>;
}

const isEmpty = async (directory: string): Promise<boolean> =>
  (await readdir(directory)).every(isFolderMetadata);

// A directory emptied by the removal goes too, so the folder of a deleted module does not outlive
// it; one that was already empty is the user's and stays.
export const removeOrphans: RemoveOrphansFunction = async ({ directories, keep }) => {
  const removed: string[] = [];
  const walk = async (directory: string): Promise<boolean> => {
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    let emptied = false;
    for (const entry of entries) {
      const path = join(directory, entry.name);
      if (!entry.isDirectory()) continue;
      if (entry.name !== "+types") {
        if (await clean(path)) emptied = true;
        continue;
      }
      for (const generated of await readdir(path)) {
        const file = join(path, generated);
        if (!keep.has(file)) {
          await rm(file);
          removed.push(file);
        }
      }
      if (await isEmpty(path)) {
        await rm(path, { recursive: true });
        emptied = true;
      }
    }
    return emptied;
  };
  const clean = async (directory: string): Promise<boolean> => {
    if (!(await walk(directory)) || !(await isEmpty(directory))) return false;
    await rm(directory, { recursive: true });
    return true;
  };
  for (const directory of directories) await clean(directory);
  return removed.sort();
};
