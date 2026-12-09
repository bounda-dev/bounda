import { parseDuration } from "../../contracts/duration.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import {
  formerNameProblem,
  lineageOf,
  mergedNameProblem,
  mergedReactionProblem,
} from "../../modules/lineage.ts";
import { capitalize, policyTrigger } from "../../modules/naming.ts";
import { RESTRICTION_BASES, type RestrictionBasis } from "../../modules/personal-data.ts";
import type { PolicyModule } from "../../modules/policy.ts";
import type { Registry } from "../../modules/registry.ts";
import { eventTypesOf, missingAggregateProblem, onProblems } from "../../modules/validate.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";

export interface PolicyRuntime {
  readonly name: string;
  /**
   * What keys its runs across renames of its aggregate or of its source: the inbox's claims, the
   * idempotency keys and the ids derived from them, its delayed runs and its dead letters.
   * `<aggregate's identity>.<key>`, a policy of another aggregate's events keyed by its source's
   * identity.
   */
  readonly identity: string;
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
  // By its name, its identity, and the name it had under each former name of its aggregate.
  readonly byName: Readonly<Record<string, PolicyRuntime>>;
  /**
   * Keyed by qualified event type, `order.OrderPlaced`.
   */
  readonly byEvent: Readonly<Record<string, readonly PolicyRuntime[]>>;
}

interface Triggers {
  readonly on: readonly string[];
  // For a policy its file's name triggers, what the name says it does, `notify` in
  // `notifyOnOrderPlaced`, and the event it reacts to; `null` for one that exports `on`.
  readonly named: { readonly action: string; readonly type: string } | null;
}

const triggersOf = (
  registry: Registry,
  path: string,
  key: string,
  module: PolicyModule,
  source: string,
): Triggers => {
  if (source !== BOUNDA_AGGREGATE && registry.aggregates[source] === undefined) {
    throw new ConfigurationError(
      `${path}: ${missingAggregateProblem(registry, source, "whose events to react to")}`,
    );
  }
  const known = new Set<string>(eventTypesOf(registry.aggregates, source));
  const lineage = lineageOf(registry.aggregates, source);
  const on = typeof module.on === "string" ? [module.on] : module.on;
  const [problem] = on === undefined ? [] : onProblems(on);
  if (problem !== undefined) throw new ConfigurationError(`${path}: ${problem}`);
  const resolve = (trigger: string): string => {
    if (known.has(trigger)) return trigger;
    const of = lineage.get(trigger);
    if (of === undefined) {
      throw new ConfigurationError(
        `${path}: "${trigger}" is not an event of the aggregate "${source}"`,
      );
    }
    if (of.retired) {
      throw new ConfigurationError(
        of.type === trigger
          ? `${path}: "${trigger}" is a retired event of the aggregate "${source}", which nothing reacts to`
          : `${path}: "${trigger}" is now "${of.type}", a retired event of the aggregate "${source}", which nothing reacts to`,
      );
    }
    // A file named after a former name reacts to the current event, keeping its name; "on" names it.
    if (on !== undefined) {
      const naming = {
        name: trigger,
        type: of.type,
        aggregate: source,
        reaction: "policy",
        named: on.includes(of.type),
      } as const;
      throw new ConfigurationError(
        `${path}: ${of.merged ? mergedNameProblem(naming) : formerNameProblem(naming)}`,
      );
    }
    if (of.merged) {
      throw new ConfigurationError(
        `${path}: ${mergedReactionProblem({
          name: trigger,
          type: of.type,
          aggregate: source,
          reaction: "policy",
        })}`,
      );
    }
    return of.type;
  };
  if (on !== undefined) return { on: on.map(resolve), named: null };
  // With the retired and former names, a name that ends with one resolves to it, to be refused or
  // read as its event, rather than to a shorter current type it also ends with.
  const trigger = policyTrigger({ key, events: [...new Set([...known, ...lineage.keys()])] });
  if (trigger === null) {
    throw new ConfigurationError(
      `${path}: its name ends with no event of the aggregate "${source}"; name the file "<action>-on-<event>.ts" or export "on"`,
    );
  }
  const type = resolve(trigger);
  return { on: [type], named: { action: key.slice(0, -`On${trigger}`.length), type } };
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
  const all = Object.entries(registry.aggregates).flatMap(([aggregate, entry]) => {
    // By source, action and event, the path of the first policy named after one of its names.
    const reactions = new Map<string, string>();
    return Object.entries(entry.policies).map(([key, policy]): PolicyRuntime => {
      const path = `aggregates.${aggregate}.policies.${key}`;
      const source = policy.source ?? aggregate;
      const { on, named } = triggersOf(registry, path, key, policy.module, source);
      // Files that name one action on two names of one event both react to it, under two
      // identities, which a rename left behind; an "on" stays the way to react twice on purpose.
      if (named !== null) {
        const reaction = JSON.stringify([source, named.action, named.type]);
        const other = reactions.get(reaction);
        if (other !== undefined) {
          throw new ConfigurationError(
            `${path}: "${named.type}" is reacted to by ${other} too, named after another of its names; keep one of them`,
          );
        }
        reactions.set(reaction, path);
      }
      const identityOf = (name: string): string => aggregates.byName[name]?.identity ?? name;
      const local = policy.source === undefined ? undefined : policy.key;
      return {
        name: `${aggregate}.${key}`,
        identity: `${identityOf(aggregate)}.${local === undefined ? key : `${identityOf(source)}${capitalize(local)}`}`,
        aggregate,
        source,
        on,
        handler: policy.module.handler as PolicyRuntime["handler"],
        delayMs: delayOf(aggregate, key, policy.module),
        restricted: restrictionBasisOf(path, policy.module.restricted),
        ports: aggregates.byName[aggregate]?.ports ?? {},
      };
    });
  });
  const byEvent: Record<string, PolicyRuntime[]> = {};
  for (const policy of all) {
    for (const type of policy.on) {
      const qualified = qualifiedEventType(policy.source, type);
      byEvent[qualified] = [...(byEvent[qualified] ?? []), policy];
    }
  }
  return {
    all,
    byName: Object.fromEntries([
      ...all.flatMap((policy) =>
        (aggregates.byName[policy.aggregate]?.formerly ?? []).map(
          (former) =>
            [`${former}.${policy.name.slice(policy.aggregate.length + 1)}`, policy] as const,
        ),
      ),
      ...all.map((policy) => [policy.identity, policy] as const),
      ...all.map((policy) => [policy.name, policy] as const),
    ]),
    byEvent,
  };
};
