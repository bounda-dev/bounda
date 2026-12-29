import { digest } from "./digest.ts";
import type { GenerationFunction } from "./generation.ts";
import type { IsOnDiskFunction, ProjectVersion } from "./version.ts";

export interface CreateReloadArgs {
  /**
   * What this evaluation was compiled from; without it, every evaluation counts as a change.
   */
  readonly version: ProjectVersion | undefined;
  /**
   * What identifies the environment the configuration would read.
   */
  readonly environment: string;
  readonly generation: GenerationFunction | undefined;
  readonly isOnDisk: IsOnDiskFunction;
  /**
   * Stops the running app, so that the next one boots from this evaluation.
   */
  readonly takeOver: () => void;
}

export interface CreateReloadFunction {
  /**
   * Called once per evaluation of the project's modules. What it returns gives the app to use,
   * from `shared`, which boots one from this evaluation when none runs.
   */
  (args: CreateReloadArgs): <App>(shared: () => Promise<App>) => Promise<App>;
}

interface Evaluations {
  count: number;
  /**
   * The one the last evaluation found, which all read: Next.js evaluates again when it loads its
   * `.env` files again.
   */
  environment?: string;
  /**
   * What the running app was booted from.
   */
  serving?: { readonly evaluation: number; readonly version: string } | undefined;
}

const KEY = Symbol.for("bounda.nextjs:evaluations");

const evaluationsOf = (): Evaluations => {
  const store = globalThis as unknown as Record<symbol, Evaluations | undefined>;
  const evaluations = store[KEY] ?? { count: 0 };
  store[KEY] = evaluations;
  return evaluations;
};

/**
 * Decides, under `next dev`, which evaluation of the project's modules the app runs. Next.js
 * evaluates them again for each part of the project it compiles, changed or not, so only another
 * version takes over from the running app, and only while it is the one on disk: a request that
 * began before a change does not bring back what it was compiled from.
 */
export const createReload: CreateReloadFunction = ({
  version,
  environment,
  generation,
  isOnDisk,
  takeOver,
}) => {
  const evaluations = evaluationsOf();
  evaluations.count += 1;
  const evaluation = evaluations.count;
  evaluations.environment = environment;
  const compiledFrom = digest(
    JSON.stringify(version?.complete === true ? [version.source, version.files] : evaluation),
  );
  const ownVersion = (): string => `${compiledFrom} ${evaluations.environment}`;
  const isServed = (): boolean => evaluations.serving?.version === ownVersion();
  // The files do not tell which of two evaluations is the older when they are not all known.
  const isNewer = (): boolean =>
    version?.complete === true || (evaluations.serving?.evaluation ?? 0) <= evaluation;
  const isCurrent = async (): Promise<boolean> => {
    if (!isNewer()) return false;
    if (version === undefined) return true;
    // Compiled before the generator ran on the change, it holds a registry written for other
    // modules, on which the app would keep states under the wrong version. Next.js compiles the new
    // registry next.
    const upToDate = (await generation?.(version.files.map(([path]) => path))) ?? true;
    return upToDate && (await isOnDisk(version)) && isNewer();
  };
  let settling: Promise<void> | undefined;
  const settle = async (): Promise<void> => {
    const current = await isCurrent();
    if (isServed()) return;
    if (!current) {
      if (evaluations.serving !== undefined) return;
      throw new Error(
        "The project changed while Next.js compiled this request, or it breaks a convention, which the terminal names: once that is fixed, reload",
      );
    }
    const replaces = evaluations.serving !== undefined;
    evaluations.serving = { evaluation, version: ownVersion() };
    if (replaces) takeOver();
  };
  return async (shared) => {
    if (!isServed()) {
      settling ??= settle().finally(() => {
        settling = undefined;
      });
      await settling;
    }
    try {
      return await shared();
    } catch (error) {
      // Nothing runs: the next evaluation to ask has to be the one on disk, whatever this one was.
      if (isServed()) evaluations.serving = undefined;
      throw error;
    }
  };
};
