import { capitalize, toKebabCase } from "./naming.ts";
import type { Registry } from "./registry.ts";

// What an event stored under a type is read as now.
export interface EventLineage {
  // The current name of its event, or of the retired event it became.
  readonly type: string;
  readonly retired: boolean;
  // What keys the event across renames, so what is keyed by it survives them: the identity the store
  // recorded for its lineage, as `storedLineageOf` gives it, and until one is recorded the first of
  // its `formerly`, or its current name when it has none. A merge never changes it.
  readonly identity: string;
  // Whether the type is one its event's `merged` lists: a reaction named after it would take
  // every event of the type it was merged into.
  readonly merged: boolean;
}

export interface NamesOfFunction {
  (module: Readonly<Partial<Record<LineageExport, unknown>>> | undefined): readonly string[];
}

const namesIn = (names: unknown): readonly string[] =>
  Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];

// The names an `<event>.upcast.ts` or a `commands/<command>.upcast.ts` module says its event or
// command was stored under before, oldest first; what is not a name is left out, for
// `validateRegistry` to refuse.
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
  /**
   * For a process handler, the event key the process's handler of `type` is named after, by the
   * type's current or a former name, when the process has one.
   */
  readonly handledBy?: string | undefined;
}

export interface MergedReactionProblemFunction {
  (args: MergedReactionProblemArgs): string;
}

const REACTS: Readonly<Record<NamedReaction, string>> = {
  policy: "react to",
  projection: "project",
  handler: "handle",
};

// Retargeted to the type a name was merged into, a reaction takes the events of its every name:
// naming the type alone, beside a reaction to it, would react twice.
const retargeted = (reaction: "policy" | "projection", type: string, naming: string): string =>
  `fold it into ${reaction === "policy" ? "the policy that does the same on" : "the read model's projection of"} ${type}, if there is one, or make it tell them apart by the payload and ${naming}`;

const handlerFile = (key: string): string => `on-${toKebabCase(key)}.ts`;

/**
 * Why a policy, a projection or a process handler named after a type merged into another is
 * refused unless a policy or a projection exports `on`: it would take every event of the type it
 * was merged into, those stored under any other name too. A process handler takes no `on`, so it
 * is told to take the type's name or, when the process handles the type already, to fold into that
 * handler. Boot and `bounda generate` both report it, in the same words.
 */
export const mergedReactionProblem: MergedReactionProblemFunction = ({
  name,
  type,
  aggregate,
  reaction,
  handledBy,
}) =>
  `"${name}" was merged into "${type}" in the aggregate "${aggregate}", so a ${reaction} named after it would ${REACTS[reaction]} every ${type}, not only those stored as ${name}; ${
    reaction !== "handler"
      ? retargeted(reaction, type, `export "on" naming "${type}"`)
      : handledBy === undefined
        ? `make it tell them apart by the payload and rename it ${handlerFile(type.charAt(0).toLowerCase() + type.slice(1))}`
        : `fold it into ${handlerFile(handledBy)}, the process's handler of ${type}, and make that tell them apart by the payload`
  }`;

/**
 * What names an event type: the `on` of a policy or of a projection, a list of a process's
 * `config`, or its `correlate`.
 */
export type NamingReaction = "policy" | "projection" | "process" | "correlate";

export interface NameProblemArgs {
  /**
   * The former or merged name it names.
   */
  readonly name: string;
  /**
   * The type that name is now, or was merged into.
   */
  readonly type: string;
  readonly aggregate: string;
  readonly reaction: NamingReaction;
  /**
   * Whether it names `type` too: the same `on`, the same list of the `config`, or the `correlate`.
   */
  readonly named: boolean;
}

export interface NameProblemFunction {
  (args: NameProblemArgs): string;
}

const inOn = (reaction: NamingReaction): reaction is "policy" | "projection" =>
  reaction === "policy" || reaction === "projection";

// A type as each names it.
const spelled = (reaction: NamingReaction, aggregate: string, type: string): string =>
  inOn(reaction)
    ? `"${type}"`
    : reaction === "process"
      ? `events.${aggregate}.${type}`
      : `from.${aggregate}.${type}(…)`;

// What names the type already, when `named` says so.
const NAMES_ALREADY: Readonly<Record<NamingReaction, string>> = {
  policy: '"on"',
  projection: '"on"',
  process: "the same list of the config",
  correlate: "correlate",
};

// How each naming says where a type went: a process's names are qualified, as its events are.
const went = ({ name, type, aggregate, reaction }: NameProblemArgs, verb: string): string =>
  inOn(reaction)
    ? `"${name}" ${verb} "${type}" in the aggregate "${aggregate}"`
    : `"${aggregate}.${name}" ${verb} "${aggregate}.${type}"`;

/**
 * Why an `on`, a process `config` or a `correlate` that names a former name of an event is
 * refused: to name the event as it is named now, or, where it names that already, to take the
 * former name out. Boot and `bounda generate` both report it for an `on`, in the same words.
 */
export const formerNameProblem: NameProblemFunction = (args) => {
  const { name, type, aggregate, reaction } = args;
  const now = went(args, "is now");
  if (args.named) {
    return `${now}, which ${NAMES_ALREADY[reaction]} names already; take ${spelled(reaction, aggregate, name)} out of it`;
  }
  if (inOn(reaction)) return `${now}; name that in "on"`;
  return `${now}; ${reaction === "process" ? "name" : "correlate"} ${spelled(reaction, aggregate, type)}`;
};

// What naming a type would take, and what names it takes, of every event of the type.
const TAKES: Readonly<Record<NamingReaction, string>> = {
  policy: "react to",
  projection: "project",
  process: "take",
  correlate: "correlate",
};
const TAKES_NOW: Readonly<Record<NamingReaction, string>> = {
  policy: "the policy reacts to",
  projection: "the projection projects",
  process: "the process takes",
  correlate: "it correlates",
};

/**
 * Why an `on`, a process `config` or a `correlate` that names a type merged into another is
 * refused: naming the type it was merged into instead, as for a former name, would take every
 * event of that type, those stored under any other name too, so it is told to fold into what takes
 * that type, or to tell the events apart by the payload, never just to name it; where it names
 * that type already, to take the merged name out. Boot and `bounda generate` both report it for an
 * `on`, in the same words.
 */
export const mergedNameProblem: NameProblemFunction = (args) => {
  const { name, type, aggregate, reaction } = args;
  const merged = went(args, "was merged into");
  const current = spelled(reaction, aggregate, type);
  if (args.named) {
    const already = `${merged}, and ${NAMES_ALREADY[reaction]} names ${current} already, so ${TAKES_NOW[reaction]} every ${type}, those stored as ${name} too`;
    return reaction === "correlate"
      ? `${already}; fold this one into it, telling them apart by the payload`
      : `${already}; take ${spelled(reaction, aggregate, name)} out of it and make the ${reaction} tell them apart by the payload`;
  }
  const instead = `instead would ${TAKES[reaction]} every ${type}, not only those stored as ${name}`;
  if (inOn(reaction)) {
    return `${merged}, so naming ${current} in "on" ${instead}; ${retargeted(reaction, type, `name ${current}`)}`;
  }
  return reaction === "process"
    ? `${merged}, so naming ${current} ${instead}; make the process tell them apart by the payload and name ${current}`
    : `${merged}, so correlating ${current} ${instead}; correlate ${current}, telling them apart by the payload`;
};
