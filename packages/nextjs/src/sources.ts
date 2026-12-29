import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export interface SourcesOfArgs {
  readonly root: string;
  readonly appDir: string;
}

export interface SourcesOfFunction {
  (args: SourcesOfArgs): string;
}

const ROOT_FILES = ["bounda.personal-data.ts", "bounda.audit.ts"];
const GENERATED = /(?:^|[\\/])(?:\+types|\.bounda)(?:[\\/]|$)/;

const filesOf = (directory: string): readonly string[] => {
  try {
    return readdirSync(directory, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile() && !GENERATED.test(entry.parentPath))
      .map(({ parentPath, name }) => join(parentPath, name));
  } catch {
    return [];
  }
};

const stampOf = (path: string): string => {
  const found = statSync(path, { bigint: true, throwIfNoEntry: false });
  return found === undefined ? "" : `${path}:${found.ctimeNs}:${found.mtimeNs}:${found.size}`;
};

/**
 * Tells one state of the files the generator reads from another, at the same places its watch
 * looks at.
 */
export const sourcesOf: SourcesOfFunction = ({ root, appDir }) =>
  [
    ...ROOT_FILES.map((name) => join(root, name)),
    ...(appDir === "." ? ["domain", "read"] : [appDir]).flatMap((name) =>
      filesOf(join(root, name)),
    ),
  ]
    .map(stampOf)
    .sort()
    .join("\n");

// A file system may stamp a change with a clock some milliseconds behind.
const CLOCK_LAG_MS = 50;

/**
 * Whether any of `paths` has changed since a run of the generator began at `time`, but for what the
 * generator itself writes.
 */
export interface ChangedSinceFunction {
  (time: number, paths: readonly string[]): boolean;
}

export const changedSince: ChangedSinceFunction = (time, paths) =>
  paths.some((path) => {
    if (GENERATED.test(path)) return false;
    const found = statSync(path, { throwIfNoEntry: false });
    return found === undefined || found.ctimeMs > time - CLOCK_LAG_MS;
  });
