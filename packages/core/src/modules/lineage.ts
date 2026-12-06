import { capitalize, toKebabCase } from "./naming.ts";
import type { Registry } from "./registry.ts";
import type { UpcastsModule } from "./upcast.ts";

// What an event stored under a type is read as now.
export interface EventLineage {
  // The current name of its event, or of the retired event it became.
  readonly type: string;
  readonly retired: boolean;
  // The first of the event's `formerly`, or its current name when it has none: the same across
  // every rename, so what is keyed by it survives them. A merge never changes it.
  readonly identity: string;
  // Whether the type is one its event's `merged` lists: a reaction named after it would take
  // every event of the type it was merged into.
  readonly merged: boolean;
}

export interface NamesOfFunction {
  (module: UpcastsModule | undefined): readonly string[];
}

const namesIn = (names: unknown): readonly string[] =>
  Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];

// The names an `<event>.upcast.ts` module says its event was stored under before, oldest first;
// what is not a name is left out, for `validateRegistry` to refuse.
export const formerlyOf: NamesOfFunction = (module) => namesIn(module?.formerly);

// The names of the types an `<event>.upcast.ts` module says were merged into its event, as
// `formerlyOf` reads them.
export const mergedOf: NamesOfFunction = (module) => namesIn(module?.merged);

export interface LineageOfFunction {
  (aggregates: Registry["aggregates"], aggregate: string): ReadonlyMap<string, EventLineage>;
}

// Every type the events of an aggregate of the registry may be stored under, current, retired,
// former and merged, by name; none for the runtime's own aggregate or one the registry lacks. A
// current or retired name wins over a former or merged one, which `validateRegistry` refuses
// anyway.
export const lineageOf: LineageOfFunction = (aggregates, aggregate) => {
  const lineage = new Map<string, EventLineage>();
  const entry = aggregates[aggregate];
  if (entry === undefined) return lineage;
  const owners = [
    ...Object.keys(entry.events).map((key) => ({ key, retired: false })),
    ...Object.keys(entry.retired ?? {}).map((key) => ({ key, retired: true })),
  ].map(({ key, retired }) => {
    const module = entry.upcasts?.[key];
    const formerly = formerlyOf(module);
    const type = capitalize(key);
    return {
      formerly,
      merged: mergedOf(module),
      of: { type, retired, identity: formerly[0] ?? type, merged: false },
    };
  });
  for (const { formerly, merged, of } of owners) {
    for (const name of formerly) lineage.set(name, of);
    for (const name of merged) lineage.set(name, { ...of, merged: true });
  }
  for (const { of } of owners) lineage.set(of.type, of);
  return lineage;
};

// The shape of a type an event module's file name gives: `order-placed.ts` is `OrderPlaced`.
const EVENT_TYPE = /^[A-Z][A-Za-z0-9]*$/;

/**
 * The exports of an `<event>.upcast.ts` module that name the types its event's stored events may
 * carry: its own former names, and those of the types merged into it.
 */
export type LineageExport = "formerly" | "merged";

const LINEAGE_EXPORTS: readonly LineageExport[] = ["formerly", "merged"];

/**
 * A problem with what an aggregate's upcast modules export as `formerly` or `merged`.
 */
export interface LineageProblem {
  /**
   * The key of the event whose upcast module it is.
   */
  readonly key: string;
  readonly message: string;
}

export interface LineageProblemsArgs {
  readonly aggregate: string;
  /**
   * What each `<event>.upcast.ts` module of the aggregate exports as `formerly` and as `merged`,
   * by event key, an export it lacks left undefined.
   */
  readonly declared: Readonly<Record<string, Readonly<Partial<Record<LineageExport, unknown>>>>>;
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

export interface LineageProblemsFunction {
  (args: LineageProblemsArgs): readonly LineageProblem[];
}

const EMPTY: Readonly<Record<LineageExport, string>> = {
  formerly:
    'export "formerly" must be a non-empty array of the event types it was stored under, oldest first',
  merged: 'export "merged" must be a non-empty array of the event types merged into it',
};

// What each export makes a name, for the messages that say it cannot be that and something else.
const ROLE: Readonly<Record<LineageExport, string>> = { formerly: "former", merged: "merged" };

/**
 * What is wrong with the names an aggregate's events declare in `formerly` and `merged`: each
 * must be the name of an event type, listed once, and no current or retired event of the
 * aggregate, its own included, nor a type of the runtime, nor a name the event's other export or
 * another event of the aggregate claims, since each stored type must read as one event. Boot and
 * `bounda generate` both report these, in the same words.
 */
export const lineageProblems: LineageProblemsFunction = ({
  aggregate,
  declared,
  events,
  retired,
  reserved,
}) => {
  const current = new Set<string>(events.map(capitalize));
  const gone = new Set<string>(retired.map(capitalize));
  // By name, the event that claimed it first and the export it named it in.
  const claimed = new Map<string, { readonly key: string; readonly export: LineageExport }>();
  const problems: LineageProblem[] = [];
  for (const [key, exports] of Object.entries(declared)) {
    const problem = (message: string) => problems.push({ key, message });
    for (const exported of LINEAGE_EXPORTS) {
      const names = exports[exported];
      if (names === undefined) continue;
      if (!Array.isArray(names) || names.length === 0) {
        problem(EMPTY[exported]);
        continue;
      }
      const seen = new Set<string>();
      for (const name of names as readonly unknown[]) {
        if (typeof name !== "string" || !EVENT_TYPE.test(name)) {
          problem(
            `${exported} names ${JSON.stringify(name)}, which is no event type such as "OrderCreated"`,
          );
          continue;
        }
        if (seen.has(name)) {
          problem(`${exported} names "${name}" twice`);
          continue;
        }
        seen.add(name);
        const owner = claimed.get(name);
        if (reserved.includes(name)) {
          problem(`${exported} names "${name}", the runtime's own event`);
        } else if (current.has(name)) {
          problem(
            `${exported} names "${name}", which is an event of the aggregate "${aggregate}" now; a name is current or ${ROLE[exported]}`,
          );
        } else if (gone.has(name)) {
          problem(
            `${exported} names "${name}", which is a retired event of the aggregate "${aggregate}"; a name is retired or ${ROLE[exported]}`,
          );
        } else if (owner?.key === key) {
          problem(
            `${exported} names "${name}", which ${owner.export} names too; a name is ${ROLE[owner.export]} or ${ROLE[exported]}`,
          );
        } else if (owner !== undefined) {
          problem(
            `${exported} names "${name}", which ${capitalize(owner.key)} names too; a stored type reads as one event`,
          );
        } else {
          claimed.set(name, { key, export: exported });
        }
      }
    }
  }
  return problems;
};

/**
 * The kinds of reaction a file is named after an event for.
 */
export type NamedReaction = "policy" | "projection" | "handler";

export interface MergedReactionProblemArgs {
  /**
   * The name in `merged` the reaction's file is named after.
   */
  readonly name: string;
  /**
   * The type it was merged into.
   */
  readonly type: string;
  readonly aggregate: string;
  readonly reaction: NamedReaction;
}

export interface MergedReactionProblemFunction {
  (args: MergedReactionProblemArgs): string;
}

const REACTS: Readonly<Record<NamedReaction, string>> = {
  policy: "react to",
  projection: "project",
  handler: "handle",
};

/**
 * Why a policy, a projection or a process handler named after a type merged into another is
 * refused unless a policy or a projection exports `on`: it would take every event of the type it
 * was merged into, those stored under any other name too. A process handler takes no `on`, so it
 * is told to take the current name, which leaves the process as it was. Boot and
 * `bounda generate` both report it, in the same words.
 */
export const mergedReactionProblem: MergedReactionProblemFunction = ({
  name,
  type,
  aggregate,
  reaction,
}) =>
  `"${name}" was merged into "${type}" in the aggregate "${aggregate}", so a ${reaction} named after it would ${REACTS[reaction]} every ${type}, not only those stored as ${name}; ${
    reaction === "handler"
      ? `rename it on-${toKebabCase(type.charAt(0).toLowerCase() + type.slice(1))}.ts`
      : `to keep it under its name, export "on" naming "${type}"`
  }`;
