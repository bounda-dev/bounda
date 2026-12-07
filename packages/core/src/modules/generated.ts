import { ConfigurationError } from "../contracts/errors.ts";
import type { Registry } from "./registry.ts";

export interface CheckGeneratedRegistryFunction {
  (registry: Registry): void;
}

/**
 * Throws `ConfigurationError` for a registry an older `bounda generate` wrote, one whose
 * aggregates and read models do not all carry `literals`: the start would run it without holding
 * its modules to what the generator read of their `on`, `formerly` and `merged`, so the types the
 * generator wrote could disagree with the app that runs. For a host that runs `.bounda/registry.ts`,
 * as `boot()`, the CLI and the hosts of `@bounda-dev/react-router` and `@bounda-dev/cloudflare`
 * call it; `createApp` and `createTestApp` take a registry built by hand too.
 */
export const checkGeneratedRegistry: CheckGeneratedRegistryFunction = (registry) => {
  const entries = [...Object.values(registry.aggregates), ...Object.values(registry.readModels)];
  if (entries.some((entry) => entry.literals === undefined)) {
    throw new ConfigurationError(
      ".bounda/ was written by an older bounda generate: run bounda generate",
    );
  }
};
