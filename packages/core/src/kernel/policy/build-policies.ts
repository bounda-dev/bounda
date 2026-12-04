import { parseDuration } from "../../contracts/duration.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import { policyTrigger } from "../../modules/naming.ts";
import { RESTRICTION_BASES, type RestrictionBasis } from "../../modules/personal-data.ts";
import type { PolicyModule } from "../../modules/policy.ts";
import type { Registry } from "../../modules/registry.ts";
import { eventTypesOf, retiredTypesOf } from "../../modules/validate.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";

export interface PolicyRuntime {
  readonly name: string;
  readonly aggregate: string;
  /**
   * The aggregate whose events the policy reacts to: its own, or the one of its folder.
   */
  readonly source: string;
  /**
   * Event types of `source`, unqualified: `OrderPaid`.
   */
  readonly on: readonly string[];
  readonly handler: (args: Record<string, unknown>) => unknown;
  readonly ports: Readonly<Record<string, unknown>>;
  /**
   * `null` for a policy that runs as soon as its event is delivered.
   */
  readonly delayMs: number | null;
  /**
   * The basis it processes restricted data on; `null` for a policy whose runs on restricted data
   * wait for the lift.
   */
  readonly restricted: RestrictionBasis | null;
}

export interface PoliciesRuntime {
  readonly all: readonly PolicyRuntime[];
  readonly byName: Readonly<Record<string, PolicyRuntime>>;
  /**
   * Keyed by qualified event type, `order.OrderPlaced`.
   */
  readonly byEvent: Readonly<Record<string, readonly PolicyRuntime[]>>;
}

const declaredTriggers = (
  path: string,
  key: string,
  module: PolicyModule,
  source: string,
  events: readonly string[],
): readonly string[] => {
  if (module.on !== undefined) return typeof module.on === "string" ? [module.on] : module.on;
  const derived = policyTrigger({ key, events });
  if (derived === null) {
    throw new ConfigurationError(
      `${path}: its name ends with no event of the aggregate "${source}"; name the file "<action>-on-<event>.ts" or export "on"`,
    );
  }
  return [derived];
};

const triggersOf = (
  registry: Registry,
  aggregate: string,
  key: string,
  module: PolicyModule,
  source: string,
): readonly string[] => {
  const path = `aggregates.${aggregate}.policies.${key}`;
  if (source !== BOUNDA_AGGREGATE && registry.aggregates[source] === undefined) {
    throw new ConfigurationError(
      `${path}: there is no aggregate "${source}" whose events to react to`,
    );
  }
  const types = eventTypesOf(registry.aggregates, source);
  const retired = retiredTypesOf(registry.aggregates, source);
  const known = new Set<string>(types);
  // With the retired types, a name that ends with one resolves to it, to be refused, rather than
  // to a shorter current type it also ends with.
  const triggers = declaredTriggers(path, key, module, source, [...types, ...retired]);
  for (const trigger of triggers) {
    if (retired.has(trigger)) {
      throw new ConfigurationError(
        `${path}: "${trigger}" is a retired event of the aggregate "${source}", which nothing reacts to`,
      );
    }
    if (!known.has(trigger)) {
      throw new ConfigurationError(
        `${path}: "${trigger}" is not an event of the aggregate "${source}"`,
      );
    }
  }
  return triggers;
};

const delayOf = (aggregate: string, key: string, module: PolicyModule): number | null => {
  if (module.delay === undefined) return null;
  try {
    return parseDuration(module.delay);
  } catch {
    throw new ConfigurationError(
      `aggregates.${aggregate}.policies.${key}: delay ${JSON.stringify(module.delay)} is not a duration such as "30s", "5m" or 60000`,
    );
  }
};

export interface RestrictionBasisOfFunction {
  (path: string, declared: unknown): RestrictionBasis | null;
}

/**
 * What a module's `restricted` declares: `null` without it. Throws `ConfigurationError` for a
 * value that is not a basis.
 */
export const restrictionBasisOf: RestrictionBasisOfFunction = (path, declared) => {
  if (declared === undefined) return null;
  if (RESTRICTION_BASES.includes(declared as RestrictionBasis)) return declared as RestrictionBasis;
  throw new ConfigurationError(
    `${path}: restricted ${JSON.stringify(declared)} is not a basis of article 18(2); use one of ${RESTRICTION_BASES.map((basis) => JSON.stringify(basis)).join(", ")}`,
  );
};

export interface BuildPoliciesArgs {
  readonly registry: Registry;
  readonly aggregates: AggregatesRuntime;
}

export interface BuildPoliciesFunction {
  (args: BuildPoliciesArgs): PoliciesRuntime;
}

/**
 * A policy whose trigger is not an event of the aggregate it listens to is a configuration error:
 * it would never run.
 */
export const buildPolicies: BuildPoliciesFunction = ({ registry, aggregates }) => {
  const all = Object.entries(registry.aggregates).flatMap(([aggregate, entry]) =>
    Object.entries(entry.policies).map(
      ([key, policy]): PolicyRuntime => ({
        name: `${aggregate}.${key}`,
        aggregate,
        source: policy.source ?? aggregate,
        on: triggersOf(registry, aggregate, key, policy.module, policy.source ?? aggregate),
        handler: policy.module.handler as PolicyRuntime["handler"],
        delayMs: delayOf(aggregate, key, policy.module),
        restricted: restrictionBasisOf(
          `aggregates.${aggregate}.policies.${key}`,
          policy.module.restricted,
        ),
        ports: aggregates.byName[aggregate]?.ports ?? {},
      }),
    ),
  );
  const byEvent: Record<string, PolicyRuntime[]> = {};
  for (const policy of all) {
    for (const type of policy.on) {
      const qualified = qualifiedEventType(policy.source, type);
      byEvent[qualified] = [...(byEvent[qualified] ?? []), policy];
    }
  }
  return {
    all,
    byName: Object.fromEntries(all.map((policy) => [policy.name, policy])),
    byEvent,
  };
};
