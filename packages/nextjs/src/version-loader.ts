import { readFile } from "node:fs/promises";
import { digest } from "./digest.ts";
import { type ProjectVersion, reachedModules } from "./version.ts";

/**
 * The part of a webpack loader's context this one uses, which Turbopack has too.
 */
export interface VersionLoaderContext {
  readonly resourcePath: string;
  readonly getOptions: () => { readonly config: string };
  readonly getResolve: (options: {
    readonly dependencyType: string;
  }) => (directory: string, specifier: string) => Promise<unknown>;
  readonly addDependency: (path: string) => void;
}

export interface VersionLoaderFunction {
  (this: VersionLoaderContext): Promise<string>;
}

/**
 * Exports from `.bounda/registry.ts`, under `next dev`, the version of the modules it is compiled
 * with, by which the app knows when to start again. Set by `withBounda`; not meant to be used by
 * hand.
 */
const versionLoader: VersionLoaderFunction = async function () {
  const registry = this.resourcePath;
  // Read here, not taken from the bundler: the generator may have written it since, or another
  // loader changed it, and the version has to be of the very text that is compiled.
  const source = await readFile(registry, "utf8");
  const resolve = this.getResolve({ dependencyType: "esm" });
  const { files, complete } = await reachedModules({
    entries: [registry, this.getOptions().config],
    resolve: (directory, specifier) =>
      resolve(directory, specifier).then(
        (path) => (typeof path === "string" ? path : undefined),
        // The bundler reports it, if it is an import.
        () => undefined,
      ),
  });
  for (const [path] of files) this.addDependency(path);
  const version: ProjectVersion = {
    files: files.map(([path, read]) => [path, path === registry ? digest(source) : read]),
    complete,
  };
  return `${source}\nexport const version = ${JSON.stringify(version)};\n`;
};

export default versionLoader;
