import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

export interface AsProjectReadsItArgs {
  readonly tsconfigPath: string;
  // As TypeScript 7 parsed them from `tsconfigPath`, what it extends included.
  readonly options: Readonly<Record<string, unknown>>;
}

export interface AsProjectReadsItFunction {
  (args: AsProjectReadsItArgs): string | null;
}

// The first TypeScript that includes no `@types` package unless `types` names it.
const TYPES_ON_REQUEST = 6;

const installedMajor = (tsconfigPath: string): number | null => {
  try {
    const { version } = createRequire(tsconfigPath)("typescript/package.json") as {
      readonly version: string;
    };
    return Number.parseInt(version, 10);
  } catch {
    return null;
  }
};

const COMMENTS = /("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMAS = /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g;

const readConfig = (path: string): Readonly<Record<string, unknown>> => {
  const keepStrings = (_: string, text: string | undefined): string => text ?? "";
  return JSON.parse(
    readFileSync(path, "utf8")
      .replace(/^\uFEFF/, "")
      .replace(COMMENTS, keepStrings)
      .replace(TRAILING_COMMAS, keepStrings),
  );
};

/**
 * What the project's own, older TypeScript takes from its `tsconfig.json` and TypeScript 7 ignores
 * without a word, which would leave `any` where the project sees a type: every installed `@types`
 * package, and `baseUrl`. Returns the content of that file with both spelled out for TypeScript 7,
 * or `null` when it reads the project's own the same.
 */
export const asProjectReadsIt: AsProjectReadsItFunction = ({ tsconfigPath, options }) => {
  const added: Record<string, unknown> = {};
  const major = installedMajor(tsconfigPath);
  if (options.types === undefined && major !== null && major < TYPES_ON_REQUEST) {
    added.types = ["*"];
  }
  if (typeof options.baseUrl === "string") {
    const base = options.baseUrl;
    // An import that matches a pattern of `paths` never falls back to `baseUrl`, so a `*` of the
    // project's own takes the place of this one.
    const paths = { "*": ["*"], ...(options.paths as Record<string, readonly string[]>) };
    added.paths = Object.fromEntries(
      Object.entries(paths).map(([pattern, targets]) => [
        pattern,
        targets.map((target) => resolve(base, target)),
      ]),
    );
  }
  if (Object.keys(added).length === 0) return null;
  const config = readConfig(tsconfigPath);
  return JSON.stringify({
    ...config,
    compilerOptions: { ...(config.compilerOptions as Record<string, unknown>), ...added },
  });
};
