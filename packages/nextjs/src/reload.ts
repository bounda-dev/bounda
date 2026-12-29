import type { NeededRegistryFunction } from "./needed-registry.ts";
import type { ProjectVersion } from "./version.ts";

export interface CreateReloadArgs {
  /**
   * What this evaluation was compiled with; without it, every evaluation counts as a change.
   */
  readonly version: ProjectVersion | undefined;
  readonly environment: string;
  readonly neededRegistry: NeededRegistryFunction | undefined;
  /**
   * Stops the running app, so that the next request boots from this evaluation.
   */
  readonly takeOver: () => void;
}

export interface CreateReloadFunction {
  /**
   * Called once per evaluation of the project's modules; what it returns, before each use of the
   * app.
   */
  (args: CreateReloadArgs): () => Promise<void>;
}

interface Evaluations {
  count: number;
  // The version the running app was booted from, and the last evaluation known to hold it.
  serving?: { readonly evaluation: number; readonly version: string };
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
 * version takes over from the running app.
 */
export const createReload: CreateReloadFunction = ({
  version,
  environment,
  neededRegistry,
  takeOver,
}) => {
  const evaluations = evaluationsOf();
  evaluations.count += 1;
  const evaluation = evaluations.count;
  const own = JSON.stringify([version?.modules ?? evaluation, environment]);
  const serve = (): void => {
    evaluations.serving = { evaluation, version: own };
  };
  // An evaluation older than the one served is of a request that began before it.
  const isChange = (): boolean =>
    evaluations.serving !== undefined &&
    evaluations.serving.version !== own &&
    evaluations.serving.evaluation < evaluation;
  let settling: Promise<void> | undefined;
  const settle = async (): Promise<void> => {
    // Compiled before the generator ran on the change: started on a registry written for other
    // modules, the app would keep states under the wrong version. Next.js compiles the new registry
    // next, and until then the running app serves.
    if (version !== undefined && neededRegistry !== undefined) {
      if ((await neededRegistry()) !== version.registry) return;
    }
    if (!isChange()) return;
    serve();
    takeOver();
  };
  return async () => {
    if (isChange()) {
      settling ??= settle().finally(() => {
        settling = undefined;
      });
      await settling;
    } else if ((evaluations.serving?.evaluation ?? 0) < evaluation) serve();
  };
};
