/**
 * Resolves to whether what the generator writes is up to date with the project on disk, once it
 * is: `false` when the project cannot be generated. `reached` are the files an evaluation of the
 * project's modules came from, since one that the watch does not look at may shape a state.
 */
export interface GenerationFunction {
  (reached: readonly string[]): Promise<boolean>;
}

// `next.config.ts` and what Next.js bundles run in one process under `next dev`, and share only
// `globalThis`.
const KEY = Symbol.for("bounda.nextjs:generation");
const store = globalThis as unknown as Record<symbol, GenerationFunction | undefined>;

export const shareGeneration = (generation: GenerationFunction): void => {
  store[KEY] = generation;
};

export const sharedGeneration = (): GenerationFunction | undefined => store[KEY];
