import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { dirname, join } from "node:path";
import { digest } from "./digest.ts";

/**
 * What tells one evaluation of the project's modules from another.
 */
export interface ProjectVersion {
  /**
   * The digest of `.bounda/registry.ts`.
   */
  readonly registry: string;
  /**
   * The digest of every module it and `bounda.config.ts` reach.
   */
  readonly modules: string;
}

export interface ResolveFunction {
  (directory: string, specifier: string): Promise<string | undefined>;
}

export interface ReachedModulesArgs {
  readonly entries: readonly string[];
  readonly resolve: ResolveFunction;
}

export interface ReachedModulesFunction {
  (args: ReachedModulesArgs): Promise<ReadonlyMap<string, string>>;
}

const MODULE = /\.[cm]?[jt]sx?$/;
const TYPE_IMPORT =
  /\b(?:import|export)\s+type\s+(?!from\b)(?:\{[^}]*\}|\*(?:\s+as\s+\w+)?|\w+)\s*from\s*["'][^"'\n]+["']/g;
// It may also match inside a comment or a string: what no file answers to is left out.
const SPECIFIER =
  /\b(?:from|import|require)\s*\(?\s*(?:\/\*[\s\S]*?\*\/\s*)*["'`]([^"'`\n]+)["'`]/g;
const GENERATED = /(?:^|[\\/])(?:\+types|\.bounda)[\\/]/;

const specifiersOf = (text: string): readonly string[] =>
  [...text.replace(TYPE_IMPORT, "").matchAll(SPECIFIER)].map(([, specifier = ""]) => specifier);

// A package installed from a registry does not change under `next dev`; one linked from the
// workspace does, and an alias of the project is no package.
const isInstalled = (directory: string, specifier: string): boolean => {
  if (/^[./]/.test(specifier)) return false;
  if (isBuiltin(specifier)) return true;
  const name = specifier.split("/", specifier.startsWith("@") ? 2 : 1).join("/");
  for (let at = directory; ; at = dirname(at)) {
    const candidate = join(at, "node_modules", name);
    if (existsSync(candidate)) return /[\\/]node_modules[\\/]/.test(realpathSync(candidate));
    if (at === dirname(at)) return false;
  }
};

/**
 * The digest of `entries` and of every file of the project they import, however far, by path. What
 * the generator writes is left out, except an entry.
 */
export const reachedModules: ReachedModulesFunction = async ({ entries, resolve }) => {
  const digests = new Map<string, string>();
  const visit = async (path: string): Promise<void> => {
    if (digests.has(path)) return;
    digests.set(path, "");
    const content = await readFile(path).catch(() => undefined);
    if (content === undefined) return;
    digests.set(path, digest(content));
    if (!MODULE.test(path)) return;
    const directory = dirname(path);
    await Promise.all(
      specifiersOf(content.toString()).map(async (specifier) => {
        if (GENERATED.test(specifier) || isInstalled(directory, specifier)) return;
        const resolved = await resolve(directory, specifier);
        if (resolved !== undefined) await visit(resolved);
      }),
    );
  };
  await Promise.all(entries.map(visit));
  return digests;
};
