import { capitalize } from "./naming.ts";
import type { Registry } from "./registry.ts";
import type { UpcastsModule } from "./upcast.ts";

/**
 * What an event stored under a type is read as now.
 */
export interface EventLineage {
  /**
   * The current name of its event, or of the retired event it became.
   */
  readonly type: string;
  readonly retired: boolean;
  /**
   * The first of the event's `formerly`, or its current name when it has none: the same across
   * every rename, so what is keyed by it survives them.
   */
  readonly identity: string;
}

export interface FormerlyOfFunction {
  (module: UpcastsModule | undefined): readonly string[];
}

/**
 * The names an `<event>.upcast.ts` module says its event was stored under before, oldest first;
 * what is not a name is left out, for `validateRegistry` to refuse.
 */
export const formerlyOf: FormerlyOfFunction = (module) => {
  const formerly: unknown = module?.formerly;
  return Array.isArray(formerly)
    ? formerly.filter((name): name is string => typeof name === "string")
    : [];
};

export interface LineageOfFunction {
  (aggregates: Registry["aggregates"], aggregate: string): ReadonlyMap<string, EventLineage>;
}

/**
 * Every type the events of an aggregate of the registry may be stored under, current, retired and
 * former, by name; none for the runtime's own aggregate or one the registry lacks. A current or
 * retired name wins over a former one, which `validateRegistry` refuses anyway.
 */
export const lineageOf: LineageOfFunction = (aggregates, aggregate) => {
  const lineage = new Map<string, EventLineage>();
  const entry = aggregates[aggregate];
  if (entry === undefined) return lineage;
  const owners = [
    ...Object.keys(entry.events).map((key) => ({ key, retired: false })),
    ...Object.keys(entry.retired ?? {}).map((key) => ({ key, retired: true })),
  ].map(({ key, retired }) => {
    const formerly = formerlyOf(entry.upcasts?.[key]);
    const type = capitalize(key);
    return { formerly, of: { type, retired, identity: formerly[0] ?? type } };
  });
  for (const { formerly, of } of owners) {
    for (const name of formerly) lineage.set(name, of);
  }
  for (const { of } of owners) lineage.set(of.type, of);
  return lineage;
};

// The shape of a type an event module's file name gives: `order-placed.ts` is `OrderPlaced`.
const EVENT_TYPE = /^[A-Z][A-Za-z0-9]*$/;

export interface FormerlyProblem {
  /**
   * The key of the event whose `formerly` it is.
   */
  readonly key: string;
  readonly message: string;
}

export interface FormerlyProblemsArgs {
  readonly aggregate: string;
  /**
   * What each `<event>.upcast.ts` module of the aggregate exports as `formerly`, by event key.
   */
  readonly formerly: Readonly<Record<string, unknown>>;
  /**
   * The keys of the aggregate's current events, and of its retired ones.
   */
  readonly events: readonly string[];
  readonly retired: readonly string[];
  /**
   * The runtime's own event types an app's event may not be named.
   */
  readonly reserved: readonly string[];
}

export interface FormerlyProblemsFunction {
  (args: FormerlyProblemsArgs): readonly FormerlyProblem[];
}

/**
 * What is wrong with the former names an aggregate's events declare: each must be the name of an
 * event type, listed once, and no current or retired event of the aggregate, its own included,
 * nor a type of the runtime, nor a name another event of the aggregate claims, since each stored
 * type must read as one event. Boot and `bounda generate` both report these, in the same words.
 */
export const formerlyProblems: FormerlyProblemsFunction = ({
  aggregate,
  formerly,
  events,
  retired,
  reserved,
}) => {
  const current = new Set<string>(events.map(capitalize));
  const gone = new Set<string>(retired.map(capitalize));
  const claimed = new Map<string, string>();
  const problems: FormerlyProblem[] = [];
  for (const [key, names] of Object.entries(formerly)) {
    const problem = (message: string) => problems.push({ key, message });
    if (!Array.isArray(names) || names.length === 0) {
      problem(
        'export "formerly" must be a non-empty array of the event types it was stored under, oldest first',
      );
      continue;
    }
    const seen = new Set<string>();
    for (const name of names as readonly unknown[]) {
      if (typeof name !== "string" || !EVENT_TYPE.test(name)) {
        problem(
          `formerly names ${JSON.stringify(name)}, which is no event type such as "OrderCreated"`,
        );
        continue;
      }
      if (seen.has(name)) {
        problem(`formerly names "${name}" twice`);
        continue;
      }
      seen.add(name);
      const owner = claimed.get(name);
      if (reserved.includes(name)) {
        problem(`formerly names "${name}", the runtime's own event`);
      } else if (current.has(name)) {
        problem(
          `formerly names "${name}", which is an event of the aggregate "${aggregate}" now; a name is current or former`,
        );
      } else if (gone.has(name)) {
        problem(
          `formerly names "${name}", which is a retired event of the aggregate "${aggregate}"; a name is retired or former`,
        );
      } else if (owner !== undefined) {
        problem(
          `formerly names "${name}", which ${capitalize(owner)} names too; a stored type reads as one event`,
        );
      } else {
        claimed.set(name, key);
      }
    }
  }
  return problems;
};
