import type { Registry } from "./registry.ts";

export interface CheckedLiteralsFunction {
  <R extends Registry>(registry: R): R;
}

const LINEAGE_EXPORTS = ["formerly", "merged"] as const;

// The module with a frozen copy of each array it exports under `names`.
const frozen = <M extends object>(module: M, names: readonly string[]): M => {
  const copies = names.flatMap((name) => {
    const value: unknown = Reflect.get(module, name);
    return Array.isArray(value) ? [[name, Object.freeze([...value])] as const] : [];
  });
  return copies.length === 0 ? module : { ...module, ...Object.fromEntries(copies) };
};

const mapValues = <T, U>(
  record: Readonly<Record<string, T>>,
  map: (value: T) => U,
): Readonly<Record<string, U>> =>
  Object.fromEntries(Object.entries(record).map(([key, value]) => [key, map(value)]));

// The registry with a frozen copy of each `on`, `formerly` and `merged`, taken once the start has
// compared them with what the generator read: whatever the app runs after, a port's `create`, a
// handler or a timer, reactions and lineage are built from what was compared, never from what
// the modules hold by then.
export const checkedLiterals: CheckedLiteralsFunction = <R extends Registry>(registry: R): R =>
  ({
    ...registry,
    aggregates: mapValues(registry.aggregates, (aggregate) => ({
      ...aggregate,
      ...(aggregate.upcasts === undefined
        ? {}
        : { upcasts: mapValues(aggregate.upcasts, (module) => frozen(module, LINEAGE_EXPORTS)) }),
      commands: mapValues(aggregate.commands, (command) =>
        command.upcasts === undefined
          ? command
          : { ...command, upcasts: frozen(command.upcasts, ["formerly"]) },
      ),
      policies: mapValues(aggregate.policies, (policy) => ({
        ...policy,
        module: frozen(policy.module, ["on"]),
      })),
    })),
    readModels: mapValues(registry.readModels, (readModel) => ({
      ...readModel,
      projections: mapValues(readModel.projections, (projections) =>
        mapValues(projections, (projection) => frozen(projection, ["on"])),
      ),
    })),
  }) as R;
