/**
 * Generates the project and resolves to the digest of the registry it needs now, `undefined` while
 * it cannot be generated.
 */
export interface NeededRegistryFunction {
  (): Promise<string | undefined>;
}

// `next.config.ts` and what Next.js bundles run in one process under `next dev`, and share only
// `globalThis`.
const KEY = Symbol.for("bounda.nextjs:needed-registry");
const store = globalThis as unknown as Record<symbol, NeededRegistryFunction | undefined>;

export const shareNeededRegistry = (neededRegistry: NeededRegistryFunction): void => {
  store[KEY] = neededRegistry;
};

export const sharedNeededRegistry = (): NeededRegistryFunction | undefined => store[KEY];
