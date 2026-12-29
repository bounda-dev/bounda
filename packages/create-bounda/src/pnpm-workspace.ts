import { readFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";

const FILE = "pnpm-workspace.yaml";

const unquoted = (item: string): string =>
  item
    .replace(/\s+#.*$/, "")
    .trim()
    .replace(/^(["'])(.*)\1$/, "$2");

// The two ways YAML writes a list of strings, which is all `packages` holds.
const packagePatterns = (yaml: string): readonly string[] => {
  const lines = yaml.split(/\r?\n/);
  const start = lines.findIndex((line) => /^packages\s*:/.test(line));
  if (start === -1) return [];
  const rest = [(lines[start] as string).replace(/^packages\s*:/, ""), ...lines.slice(start + 1)];
  const end = rest.findIndex((line, index) => index > 0 && /^[^\s#\-\]]/.test(line));
  const block = (end === -1 ? rest : rest.slice(0, end)).map((line) =>
    line.replace(/^\s*#.*$/, ""),
  );
  const inline = /^\s*\[([^\]]*)\]/.exec(block.join("\n"));
  const items =
    inline === null
      ? block.flatMap((line) => /^\s*-\s+(.*)$/.exec(line)?.[1] ?? [])
      : (inline[1] as string).split(",");
  return items.map(unquoted).filter((item) => item !== "");
};

const matcherOf = (pattern: string): RegExp => {
  const source = pattern
    .replace(/^\.\//, "")
    .replace(/\/+$/, "")
    .replace(/[.+^$()|[\]\\]/g, "\\$&")
    .replace(/\{([^{}]*)\}/g, (_, options: string) => `(?:${options.replaceAll(",", "|")})`)
    .replace(/\*\*\/|\*\*|\*|\?/g, (glob) =>
      glob === "**/" ? "(?:.*/)?" : glob === "**" ? ".*" : glob === "*" ? "[^/]*" : "[^/]",
    );
  return new RegExp(`^${source}$`);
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
    const yaml = await readFile(join(root, FILE), "utf8").catch(() => null);
    if (yaml !== null) {
      const path = relative(root, project).replaceAll("\\", "/");
      const patterns = packagePatterns(yaml);
      const matches = (pattern: string): boolean => matcherOf(pattern).test(path);
      return (
        patterns.some((pattern) => !pattern.startsWith("!") && matches(pattern)) &&
        !patterns.some((pattern) => pattern.startsWith("!") && matches(pattern.slice(1)))
      );
    }
    below = root;
    root = dirname(root);
  }
  return false;
};
