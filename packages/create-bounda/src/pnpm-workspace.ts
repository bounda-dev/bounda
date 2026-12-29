import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import picomatch from "picomatch";
import { parseDocument } from "yaml";

const packagePatterns = (yaml: string): readonly string[] => {
  const settings = parseDocument(yaml).toJS() as { readonly packages?: unknown } | null;
  const packages = settings?.packages;
  return Array.isArray(packages) ? packages.map(String) : [];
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
  return picomatch(included)(manifest) && !picomatch(excluded, { dot: true })(manifest);
};

export interface BelongsToPnpmWorkspaceFunction {
  (directory: string): Promise<boolean>;
}

/**
 * Whether pnpm would install `directory` as a project of a workspace above it. As in pnpm, only the
 * nearest `pnpm-workspace.yaml` counts, and one that does not list the project leaves it alone.
 */
export const belongsToPnpmWorkspace: BelongsToPnpmWorkspaceFunction = async (directory) => {
  const project = resolve(directory);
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
