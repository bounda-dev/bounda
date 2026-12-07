import type { Registry } from "../modules/registry.ts";

export interface StampedFunction {
  <R extends Registry>(registry: R): R;
}

// A registry built by hand, as `bounda generate` would stamp it: `literals: {}` on each aggregate
// and read model without them, which holds no module to a literal. Every start refuses a registry
// without the stamp, so the repository's own tests stamp theirs here; the runtime has no exemption.
export const stamped: StampedFunction = <R extends Registry>(registry: R): R =>
  ({
    ...registry,
    aggregates: Object.fromEntries(
      Object.entries(registry.aggregates).map(([name, entry]) => [
        name,
        { ...entry, literals: entry.literals ?? {} },
      ]),
    ),
    readModels: Object.fromEntries(
      Object.entries(registry.readModels).map(([name, entry]) => [
        name,
        { ...entry, literals: entry.literals ?? {} },
      ]),
    ),
  }) as R;
