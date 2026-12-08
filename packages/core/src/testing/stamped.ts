import type {
  AggregateEntry,
  AggregateLiterals,
  ReadModelEntry,
  ReadModelLiterals,
  Registry,
} from "../modules/registry.ts";

type HandBuilt<Entry extends { readonly literals: object }> = Omit<Entry, "literals"> &
  Partial<Pick<Entry, "literals">>;

export interface HandBuiltRegistry extends Omit<Registry, "aggregates" | "readModels"> {
  readonly aggregates: Readonly<Record<string, HandBuilt<AggregateEntry>>>;
  readonly readModels: Readonly<Record<string, HandBuilt<ReadModelEntry>>>;
}

export type Stamped<R extends HandBuiltRegistry> = Omit<R, "aggregates" | "readModels"> & {
  readonly aggregates: {
    readonly [K in keyof R["aggregates"]]: R["aggregates"][K] & {
      readonly literals: AggregateLiterals;
    };
  };
  readonly readModels: {
    readonly [K in keyof R["readModels"]]: R["readModels"][K] & {
      readonly literals: ReadModelLiterals;
    };
  };
};

export interface StampedFunction {
  <R extends HandBuiltRegistry>(registry: R): Stamped<R>;
}

// A registry built by hand, as `bounda generate` would stamp it: `literals: {}` on each aggregate
// and read model without them, which holds no module to a literal. Every start refuses a registry
// without the stamp, so the repository's own tests stamp theirs here; the runtime has no exemption.
export const stamped: StampedFunction = <R extends HandBuiltRegistry>(registry: R): Stamped<R> =>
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
  }) as Stamped<R>;
