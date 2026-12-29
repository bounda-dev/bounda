import { readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import picomatch from "picomatch";
import { parse } from "yaml";

const packagePatterns = (yaml: string): readonly string[] => {
  try {
    const settings = parse(yaml) as { readonly packages?: unknown } | null;
    const packages = settings?.packages;
    return Array.isArray(packages) ? packages.map(String) : [];
  } catch {
    // Not YAML: the project is written all the same.
    return [];
  }
};

// pnpm looks for manifests, not folders, which is why `apps/**` takes in `apps` itself.
const manifestIn = (folder: string): string => `${folder.replace(/\/+$/, "")}/package.json`;

const covers = (patterns: readonly string[], path: string): boolean => {
  const manifest = manifestIn(path);
  const included = patterns.filter((pattern) => !pattern.startsWith("!")).map(manifestIn);
  const excluded = patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => manifestIn(pattern.slice(1)));
  // As in pnpm, only an exclusion's wildcards reach folders whose name starts with a dot.
  return (
    picomatch(included, { posix: true })(manifest) &&
    !picomatch(excluded, { dot: true, posix: true })(manifest)
  );
};

// The project's folder may not exist yet; whatever of its path does can still be a symlink.
const realPathOf = async (path: string): Promise<string> => {
  const real = await realpath(path).catch(() => null);
  if (real !== null || dirname(path) === path) return real ?? path;
  return join(await realPathOf(dirname(path)), basename(path));
};

export interface BelongsToPnpmWorkspaceFunction {
  (directory: string): Promise<boolean>;
}

/**
 * Whether pnpm would install `directory` as a project of a workspace above it. As in pnpm, only the
 * nearest `pnpm-workspace.yaml` counts, and one that does not list the project leaves it alone.
 */
export const belongsToPnpmWorkspace: BelongsToPnpmWorkspaceFunction = async (directory) => {
  const project = await realPathOf(resolve(directory));
  for (let root = dirname(project), below = project; root !== below; ) {
    const yaml = await readFile(join(root, "pnpm-workspace.yaml"), "utf8").catch(() => null);
    if (yaml !== null) {
      return covers(packagePatterns(yaml), relative(root, project).replaceAll("\\", "/"));
    }
    below = root;
    root = dirname(root);
  }
  return false;
};
