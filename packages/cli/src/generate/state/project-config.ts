import { readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export interface AsProjectReadsItArgs {
  readonly tsconfigPath: string;
  // The options TypeScript 7 parses from a config file, what it extends included.
  readonly parse: (path: string) => Promise<Readonly<Record<string, unknown>>>;
}

export interface ConfigAsRead {
  // The config to open: the project's own, or one of `files`.
  readonly path: string;
  // Configs that are not on disk, by absolute path.
  readonly files: ReadonlyMap<string, string>;
}

export interface AsProjectReadsItFunction {
  (args: AsProjectReadsItArgs): Promise<ConfigAsRead>;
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

const optionsAsRead = (
  options: Readonly<Record<string, unknown>>,
  major: number | null,
): Readonly<Record<string, unknown>> => {
  const added: Record<string, unknown> = {};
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
  return added;
};

const isDirectory = (path: string): Promise<boolean> =>
  stat(path).then(
    (found) => found.isDirectory(),
    () => false,
  );

const COMMENTS = /("(?:\\.|[^"\\])*")|\/\/.*|\/\*[\s\S]*?\*\//g;
const TRAILING_COMMAS = /("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g;

// `references` is the one field a config does not inherit and TypeScript's API does not tell. A file
// only TypeScript's own parser accepts, in UTF-16 say, is taken to have none.
const referencesOf = async (path: string): Promise<readonly string[]> => {
  const keepStrings = (_: string, text: string | undefined): string => text ?? "";
  const text = await readFile(path, "utf8");
  let references: readonly string[];
  try {
    const config = JSON.parse(
      text
        .replace(/^\uFEFF/, "")
        .replace(COMMENTS, keepStrings)
        .replace(TRAILING_COMMAS, keepStrings),
    );
    // Any other entry is malformed, which is TypeScript's to report.
    references = [config.references ?? []]
      .flat()
      .map((reference) => reference?.path)
      .filter((target) => typeof target === "string");
  } catch {
    return [];
  }
  return Promise.all(
    references.map(async (reference) => {
      const target = resolve(dirname(path), reference);
      return (await isDirectory(target)) ? join(target, "tsconfig.json") : target;
    }),
  );
};

interface Config {
  readonly added: Readonly<Record<string, unknown>>;
  readonly references: readonly string[];
}

// Beside the original: a config that names no `include` takes the files of its own directory.
const besideOf = (path: string): string => `${path}.bounda-infer.json`;

/**
 * What the project's own, older TypeScript takes from its `tsconfig.json` and TypeScript 7 ignores
 * without a word, which would leave `any` where the project sees a type: every installed `@types`
 * package, and `baseUrl`. When the config or one it references leaves either to TypeScript, each
 * of them is read through another that extends it and spells them out.
 */
export const asProjectReadsIt: AsProjectReadsItFunction = async ({ tsconfigPath, parse }) => {
  const major = installedMajor(tsconfigPath);
  const configs = new Map<string, Config>();
  const paths = [tsconfigPath];
  // Grows as it goes over the references of each.
  for (const path of paths) {
    if (configs.has(path)) continue;
    const options = await parse(path).catch((error: unknown) => {
      if (path === tsconfigPath) throw error;
      // A reference that is not there is TypeScript's to report.
      return null;
    });
    if (options === null) continue;
    const references = await referencesOf(path);
    configs.set(path, { added: optionsAsRead(options, major), references });
    paths.push(...references);
  }
  if ([...configs.values()].every(({ added }) => Object.keys(added).length === 0)) {
    return { path: tsconfigPath, files: new Map() };
  }
  const files = [...configs].map(([path, { added, references }]) => {
    const content = {
      extends: path,
      compilerOptions: added,
      references: references.map((reference) => ({
        path: configs.has(reference) ? besideOf(reference) : reference,
      })),
    };
    return [besideOf(path), JSON.stringify(content)] as const;
  });
  return { path: besideOf(tsconfigPath), files: new Map(files) };
};
