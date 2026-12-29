import { digest } from "./digest.ts";
import { type ProjectVersion, reachedModules } from "./version.ts";

/**
 * The part of a webpack loader's context this one uses, which Turbopack has too.
 */
export interface VersionLoaderContext {
  readonly resourcePath: string;
  readonly getOptions: () => { readonly config: string };
  readonly getResolve: (
    options: object,
  ) => (directory: string, specifier: string) => Promise<unknown>;
  readonly addDependency: (path: string) => void;
}

export interface VersionLoaderFunction {
  (this: VersionLoaderContext, source: string): Promise<string>;
}

/**
 * Exports from `.bounda/registry.ts`, under `next dev`, the version of the modules it is compiled
 * with, by which the app knows when to start again. Set by `withBounda`; not meant to be used by
 * hand.
 */
const versionLoader: VersionLoaderFunction = async function (source) {
  // Turbopack in Next.js 15.5 fails without the options.
  const resolve = this.getResolve({});
  const digests = await reachedModules({
    entries: [this.resourcePath, this.getOptions().config],
    resolve: (directory, specifier) =>
      resolve(directory, specifier).then(
        (path) => (typeof path === "string" ? path : undefined),
        // The bundler reports it, if it is an import.
        () => undefined,
      ),
  });
  for (const path of digests.keys()) this.addDependency(path);
  const version: ProjectVersion = {
    registry: digest(source),
    modules: digest(JSON.stringify([...digests].sort(([a], [b]) => (a < b ? -1 : 1)))),
  };
  return `${source}\nexport const version = ${JSON.stringify(version)};\n`;
};

export default versionLoader;
