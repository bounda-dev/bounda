import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export interface ConfigInMemory {
  readonly path: string;
  readonly content: string;
}

export interface AsProjectReadsItArgs {
  readonly tsconfigPath: string;
  // As TypeScript 7 parsed them from `tsconfigPath`.
  readonly options: Readonly<Record<string, unknown>>;
}

export interface AsProjectReadsItFunction {
  (args: AsProjectReadsItArgs): ConfigInMemory | null;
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

/**
 * What the project's own, older TypeScript takes from its `tsconfig.json` and TypeScript 7 ignores
 * without a word, which would leave `any` where the project sees a type: every installed `@types`
 * package, and `baseUrl`. Returns a config that extends the project's and spells both out for
 * TypeScript 7, or `null` when it reads the project's own the same.
 */
export const asProjectReadsIt: AsProjectReadsItFunction = ({ tsconfigPath, options }) => {
  const compilerOptions: Record<string, unknown> = {};
  const major = installedMajor(tsconfigPath);
  if (options.types === undefined && major !== null && major < TYPES_ON_REQUEST) {
    compilerOptions.types = ["*"];
  }
  if (typeof options.baseUrl === "string") {
    const base = options.baseUrl;
    const paths = (options.paths ?? {}) as Readonly<Record<string, readonly string[]>>;
    compilerOptions.paths = {
      ...Object.fromEntries(
        Object.entries(paths).map(([pattern, targets]) => [
          pattern,
          targets.map((target) => resolve(base, target)),
        ]),
      ),
      "*": [...(paths["*"] ?? []), "*"].map((target) => resolve(base, target)),
    };
  }
  if (Object.keys(compilerOptions).length === 0) return null;
  return {
    // Beside the project's: a config that names no `include` takes the files of its own directory.
    path: join(dirname(tsconfigPath), "tsconfig.bounda-infer.json"),
    content: JSON.stringify({ extends: tsconfigPath, compilerOptions }),
  };
};
