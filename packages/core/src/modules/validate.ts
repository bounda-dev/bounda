import { ConfigurationError } from "../contracts/errors.ts";
import {
  BOUNDA_AGGREGATE,
  BOUNDA_EVENTS,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "./bounda-events.ts";
import { checkedLiterals } from "./checked-literals.ts";
import type { CommandEntry } from "./command.ts";
import {
  commandLineageProblems,
  type DeclaredCommand,
  type RefusedCommandExport,
  refusedCommandExportProblem,
} from "./command-lineage.ts";
import { checkGeneratedRegistry } from "./generated.ts";
import {
  formerlyOf,
  formerNameProblem,
  type LineageExport,
  lineageOf,
  lineageProblems,
  mergedNameProblem,
  mergedReactionProblem,
  missingAggregateIdProblem,
  reactionNameProblems,
  streamLineageProblems,
} from "./lineage.ts";
import { capitalize } from "./naming.ts";
import type { PortModules } from "./port.ts";
import type { ProcessEntry } from "./process.ts";
import { projectedTypes, projectionTriggers } from "./projection.ts";
import type { FormerlyLiteral, Registry } from "./registry.ts";

interface Problem {
  readonly path: string;
  readonly message: string;
}

const isFunction = (value: unknown): boolean => typeof value === "function";

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null;

const requireFunction = (problems: Problem[], owner: object, path: string, name: string): void => {
  if (!isFunction(Reflect.get(owner, name))) {
    problems.push({ path, message: `missing export "${name}" (expected a function)` });
  }
};

const optionalFunction = (problems: Problem[], owner: object, path: string, name: string): void => {
  const value: unknown = Reflect.get(owner, name);
  if (value !== undefined && !isFunction(value)) {
    problems.push({ path, message: `export "${name}" must be a function` });
  }
};

const json = (value: unknown): string => {
  try {
    return JSON.stringify(value) ?? typeof value;
  } catch {
    return typeof value;
  }
};

// A value a module exports, as a message shows it: an array as the generator writes one.
const shown = (value: unknown): string =>
  Array.isArray(value) ? `[${value.map(json).join(", ")}]` : json(value);

// What the generator typed the app by, and checked, holds only while each module exports what it
// read: a module changed since, or that changes what it declares, would run as nothing typed it.
const requireAsRead = (
  problems: Problem[],
  path: string,
  name: string,
  exported: unknown,
  read: string | readonly string[] | null,
): void => {
  const same =
    read === null
      ? exported === undefined
      : typeof read === "string"
        ? exported === read
        : Array.isArray(exported) &&
          exported.length === read.length &&
          read.every((value, index) => exported[index] === value);
  if (same) return;
  // The start cannot tell a module changed since the generator ran from one that changes what it
  // declares, or declares it in a form the generator does not read, so it names both.
  problems.push({
    path,
    message: `${exported === undefined ? `exports no ${name}` : `exports ${name} = ${shown(exported)}`} but bounda generate read ${read === null ? "none" : shown(read)}: run bounda generate again if the module changed since it ran; otherwise declare ${name} alone, as a literal of what the module exports, and change it nowhere`,
  });
};

const requireFolding = (problems: Problem[], event: object, path: string): void => {
  const exported = ["begin", "evolve"].filter((name) => Reflect.get(event, name) !== undefined);
  if (exported.length === 0) {
    problems.push({ path, message: 'missing export "begin" or "evolve" (expected a function)' });
  }
  for (const name of exported) requireFunction(problems, event, path, name);
};

const requireImplementations = (
  problems: Problem[],
  ports: PortModules | undefined,
  path: string,
): void => {
  for (const [port, implementations] of Object.entries(ports ?? {})) {
    if (Object.keys(implementations).length === 0) {
      problems.push({ path: `${path}.${port}`, message: "has no implementations" });
    }
    for (const [name, module] of Object.entries(implementations)) {
      const at = `${path}.${port}.${name}`;
      const exported = isRecord(module) ? module : {};
      const hasDefault = Reflect.get(exported, "default") !== undefined;
      const create: unknown = Reflect.get(exported, "create");
      if (hasDefault && create !== undefined) {
        problems.push({ path: at, message: 'exports both "default" and "create" (expected one)' });
      } else if (create !== undefined && !isFunction(create)) {
        problems.push({ path: at, message: 'export "create" must be a function' });
      } else if (!hasDefault && create === undefined) {
        problems.push({ path: at, message: 'missing export "default" or "create"' });
      }
    }
  }
};

// The exports an event's upcast module may have besides `upcasts`, which a state's may not.
const EVENT_ONLY_EXPORTS = ["formerly", "merged", "retired"] as const;

const isUpcastChain = (upcasts: unknown): boolean =>
  Array.isArray(upcasts) && upcasts.length > 0 && upcasts.every(isFunction);

const UPCAST_CHAIN_PROBLEM =
  'export "upcasts" must be a non-empty array of functions, oldest version first';

const validateStateUpcasts = (problems: Problem[], process: ProcessEntry, path: string): void => {
  const module = process.stateUpcasts as object;
  const besides = EVENT_ONLY_EXPORTS.filter((name) => Reflect.get(module, name) !== undefined);
  if (besides.length > 0) {
    problems.push({
      path,
      message: `exports ${besides.map((name) => `"${name}"`).join(", ")}: state.upcast.ts exports only "upcasts" and "deadlines", the schema history of the process's state`,
    });
  }
  if (process.module.state === undefined) {
    problems.push({ path, message: "the process declares no state to upcast" });
  }
  const upcasts: unknown = Reflect.get(module, "upcasts");
  if (upcasts === undefined) {
    problems.push({ path, message: 'missing export "upcasts"' });
  } else if (!isUpcastChain(upcasts)) {
    problems.push({ path, message: UPCAST_CHAIN_PROBLEM });
  }
  const deadlines: unknown = Reflect.get(module, "deadlines");
  if (
    deadlines !== undefined &&
    !(
      isRecord(deadlines) &&
      !Array.isArray(deadlines) &&
      Object.values(deadlines).every((field) => typeof field === "string")
    )
  ) {
    problems.push({
      path,
      message:
        'export "deadlines" must be an object of the names deadlines had before to the ones they have now',
    });
  }
};

const REFUSED_COMMAND_EXPORTS: readonly RefusedCommandExport[] = ["merged", "retired"];

// A command's upcast module; what it exports as `formerly` is held to the app's other commands
// once every aggregate is read.
const validateCommandUpcasts = (
  problems: Problem[],
  path: string,
  module: NonNullable<CommandEntry["upcasts"]>,
  read: FormerlyLiteral | undefined,
): void => {
  const upcasts: unknown = Reflect.get(module, "upcasts");
  const formerly: unknown = Reflect.get(module, "formerly");
  if (read !== undefined) requireAsRead(problems, path, "formerly", formerly, read.formerly);
  for (const exported of REFUSED_COMMAND_EXPORTS) {
    if (Reflect.get(module, exported) !== undefined) {
      problems.push({ path, message: refusedCommandExportProblem(exported) });
    }
  }
  if (upcasts === undefined && formerly === undefined) {
    problems.push({ path, message: 'missing export "upcasts" or "formerly"' });
  } else if (upcasts !== undefined && !isUpcastChain(upcasts)) {
    problems.push({ path, message: UPCAST_CHAIN_PROBLEM });
  }
};

const validateAggregate = (
  problems: Problem[],
  name: string,
  aggregate: Registry["aggregates"][string],
): void => {
  const base = `aggregates.${name}`;
  if (name === BOUNDA_AGGREGATE) {
    problems.push({
      path: base,
      message: `"${BOUNDA_AGGREGATE}" is the runtime's own aggregate; give yours another name`,
    });
  }
  const state = aggregate.state;
  if (state !== undefined) {
    const path = `${base}.state`;
    if (state.initialState !== undefined && !isRecord(state.initialState)) {
      problems.push({ path, message: 'export "initialState" must be an object' });
    }
    if (state.aggregateId !== undefined && typeof state.aggregateId !== "string") {
      problems.push({ path, message: 'export "aggregateId" must be the name of a payload field' });
    }
    // Commands read the aggregate's id from `<aggregate>Id` by default, which a rename would move.
    if (state.formerly !== undefined && state.aggregateId === undefined) {
      problems.push({
        path,
        message: missingAggregateIdProblem(name, formerlyOf({ formerly: state.formerly })),
      });
    }
    const read = aggregate.literals?.state;
    if (read !== undefined)
      requireAsRead(problems, path, "formerly", state.formerly, read.formerly);
  }
  if (aggregate.stateFingerprint !== undefined && aggregate.stateFingerprint === "") {
    problems.push({ path: `${base}.stateFingerprint`, message: "must not be empty" });
  }
  for (const [key, event] of Object.entries(aggregate.events)) {
    if (capitalize(key) === SCHEDULED_COMMAND_FAILED_EVENT) {
      problems.push({
        path: `${base}.events.${key}`,
        message: `"${SCHEDULED_COMMAND_FAILED_EVENT}" is the runtime's own event; give yours another name`,
      });
    }
    requireFolding(problems, event, `${base}.events.${key}`);
    optionalFunction(problems, event, `${base}.events.${key}`, "payload");
  }
  for (const [key, module] of Object.entries(aggregate.retired ?? {})) {
    const path = `${base}.retired.${key}`;
    if (key in aggregate.events) {
      problems.push({
        path,
        message: `is also ${base}.events.${key}; an event is current or retired`,
      });
    }
    if (Reflect.get(module, "retired") !== true) {
      problems.push({ path, message: 'export "retired" must be true' });
    }
  }
  const declared: Record<string, Partial<Record<LineageExport, unknown>>> = {};
  for (const [key, module] of Object.entries(aggregate.upcasts ?? {})) {
    const path = `${base}.upcasts.${key}`;
    const upcasts: unknown = Reflect.get(module, "upcasts");
    const formerly: unknown = Reflect.get(module, "formerly");
    const merged: unknown = Reflect.get(module, "merged");
    const hasNames = formerly !== undefined || merged !== undefined;
    declared[key] = { formerly, merged };
    const read = aggregate.literals?.upcasts?.[key];
    if (read !== undefined) {
      requireAsRead(problems, path, "formerly", formerly, read.formerly);
      requireAsRead(problems, path, "merged", merged, read.merged);
    }
    if (key in (aggregate.retired ?? {})) {
      if (upcasts !== undefined) {
        problems.push({
          path,
          message: `"${key}" is retired, and a retired event is read as stored: its upcast module exports only "formerly" and "merged"`,
        });
      } else if (!hasNames) {
        problems.push({ path, message: 'missing export "formerly" or "merged"' });
      }
      continue;
    }
    if (!(key in aggregate.events)) {
      problems.push({ path, message: `there is no event "${key}" to upcast` });
    }
    if (upcasts === undefined && !hasNames) {
      problems.push({ path, message: 'missing export "upcasts", "formerly" or "merged"' });
    } else if (upcasts !== undefined && !isUpcastChain(upcasts)) {
      problems.push({
        path,
        message: 'export "upcasts" must be a non-empty array of functions, oldest version first',
      });
    }
  }
  for (const { key, message } of lineageProblems({
    aggregate: name,
    declared,
    events: Object.keys(aggregate.events),
    retired: Object.keys(aggregate.retired ?? {}),
    reserved: [SCHEDULED_COMMAND_FAILED_EVENT],
  })) {
    problems.push({ path: `${base}.upcasts.${key}`, message });
  }
  requireImplementations(problems, aggregate.ports, `${base}.ports`);
  for (const [key, entry] of Object.entries(aggregate.commands)) {
    const path = `${base}.commands.${key}`;
    requireFunction(problems, entry.module, path, "handler");
    optionalFunction(problems, entry.module, path, "payload");
    const rejections: unknown = Reflect.get(entry.module, "rejections");
    if (rejections !== undefined && !isFunction(rejections)) {
      problems.push({
        path,
        message: 'export "rejections" must be a function returning a message for each code',
      });
    }
    if (entry.upcasts !== undefined) {
      validateCommandUpcasts(
        problems,
        `${path}.upcasts`,
        entry.upcasts,
        aggregate.literals?.commands?.[key],
      );
    }
  }
  for (const [key, policy] of Object.entries(aggregate.policies)) {
    const path = `${base}.policies.${key}`;
    const read = aggregate.literals?.policies?.[key];
    if (read !== undefined) requireAsRead(problems, path, "on", policy.module.on, read.on);
    requireFunction(problems, policy.module, path, "handler");
  }
  const processNames: Record<string, unknown> = {};
  for (const [key, module] of [
    ...Object.entries(aggregate.processes).map(([key, { module }]) => [key, module] as const),
    ...Object.entries(aggregate.retiredProcesses ?? {}),
  ]) {
    const formerly: unknown = Reflect.get(module, "formerly");
    if (formerly !== undefined) processNames[key] = formerly;
    const read = aggregate.literals?.processes?.[key];
    if (read !== undefined) {
      const path = `${base}.${key in aggregate.processes ? "processes" : "retiredProcesses"}.${key}`;
      requireAsRead(problems, path, "formerly", formerly, read.formerly);
    }
  }
  for (const [key, module] of Object.entries(aggregate.retiredProcesses ?? {})) {
    const path = `${base}.retiredProcesses.${key}`;
    if (key in aggregate.processes) {
      problems.push({
        path,
        message: `is also ${base}.processes.${key}; a process is current or retired`,
      });
    }
    if (Reflect.get(module, "retired") !== true) {
      problems.push({ path, message: 'export "retired" must be true' });
    }
  }
  for (const { key, message } of streamLineageProblems({
    of: "process",
    within: name,
    declared: processNames,
    current: Object.keys(aggregate.processes),
    retired: Object.keys(aggregate.retiredProcesses ?? {}),
    reserved: [],
  })) {
    const field = key in aggregate.processes ? "processes" : "retiredProcesses";
    problems.push({ path: `${base}.${field}.${key}`, message });
  }
  for (const [key, process] of Object.entries(aggregate.processes)) {
    // A reaction's qualified name is its identity in the inbox: sharing it, the policy and the
    // process would each skip the events the other handled.
    if (Object.hasOwn(aggregate.policies, key)) {
      problems.push({
        path: `${base}.processes.${key}`,
        message: `is also the name of ${base}.policies.${key}; give one of them another name`,
      });
    }
    requireFunction(problems, process.module, `${base}.processes.${key}`, "config");
    optionalFunction(problems, process.module, `${base}.processes.${key}`, "state");
    optionalFunction(problems, process.module, `${base}.processes.${key}`, "correlate");
    for (const [source, handlers] of Object.entries(process.handlers)) {
      for (const [event, handler] of Object.entries(handlers)) {
        requireFunction(
          problems,
          handler,
          `${base}.processes.${key}.handlers.${source}.${event}`,
          "handler",
        );
      }
    }
    for (const [field, handler] of Object.entries(process.deadlines ?? {})) {
      requireFunction(problems, handler, `${base}.processes.${key}.deadlines.${field}`, "handler");
    }
    if (process.stateUpcasts !== undefined) {
      validateStateUpcasts(problems, process, `${base}.processes.${key}.stateUpcasts`);
    }
  }
};

export interface OnProblemsFunction {
  (triggers: readonly string[]): readonly string[];
}

// A reaction to no event never runs, and one that names a type twice would run twice for each.
export const onProblems: OnProblemsFunction = (triggers) => {
  if (triggers.length === 0) {
    return ['"on" names no event, so nothing ever triggers it; name at least one'];
  }
  const repeated = triggers.filter((trigger, index) => triggers.indexOf(trigger) !== index);
  return [...new Set(repeated)].map((trigger) => `"on" names "${trigger}" more than once`);
};

export interface EventTypesOfFunction {
  (aggregates: Registry["aggregates"], aggregate: string): readonly string[];
}

/**
 * The event types an aggregate of the registry, or the runtime's own, emits.
 */
export const eventTypesOf: EventTypesOfFunction = (aggregates, aggregate) =>
  aggregate === BOUNDA_AGGREGATE
    ? Object.values(BOUNDA_EVENTS)
    : Object.keys(aggregates[aggregate]?.events ?? {}).map(capitalize);

// The retired aggregates, and the names every aggregate declares in `formerly`, against the rules
// boot and the generator share.
const validateAggregateNames = (problems: Problem[], registry: Registry): void => {
  const declared: Record<string, unknown> = {};
  for (const [name, aggregate] of Object.entries(registry.aggregates)) {
    if (aggregate.state?.formerly !== undefined) declared[name] = aggregate.state.formerly;
  }
  for (const [name, retired] of Object.entries(registry.retiredAggregates ?? {})) {
    const path = `retiredAggregates.${name}`;
    if (name in registry.aggregates) {
      problems.push({
        path,
        message: `is also aggregates.${name}; an aggregate is current or retired`,
      });
    }
    if (Reflect.get(retired.state, "retired") !== true) {
      problems.push({ path: `${path}.state`, message: 'export "retired" must be true' });
    }
    const formerly: unknown = Reflect.get(retired.state, "formerly");
    if (formerly !== undefined) declared[name] = formerly;
    const read = retired.literals?.state;
    if (read !== undefined) {
      requireAsRead(problems, `${path}.state`, "formerly", formerly, read.formerly);
    }
  }
  for (const { key, message } of streamLineageProblems({
    of: "aggregate",
    declared,
    current: Object.keys(registry.aggregates),
    retired: Object.keys(registry.retiredAggregates ?? {}),
    reserved: [BOUNDA_AGGREGATE],
  })) {
    const field = key in registry.aggregates ? "aggregates" : "retiredAggregates";
    problems.push({ path: `${field}.${key}.state`, message });
  }
};

// Holds the names each aggregate's policies take to those of its processes, current, former and
// retired, which boot and the generator share.
const validateReactionNames = (problems: Problem[], registry: Registry): void => {
  const formerlyOfModule = (module: object | undefined): readonly string[] =>
    formerlyOf(module as { readonly formerly?: unknown } | undefined);
  for (const [name, aggregate] of Object.entries(registry.aggregates)) {
    const policies = Object.fromEntries(
      Object.entries(aggregate.policies).map(([key, { source, key: local }]) => [
        key,
        source === undefined || local === undefined
          ? null
          : { local, formerly: formerlyOfModule(registry.aggregates[source]?.state) },
      ]),
    );
    const processes = Object.fromEntries(
      Object.entries(aggregate.processes).map(([key, { module }]) => [
        key,
        formerlyOfModule(module),
      ]),
    );
    const retiredProcesses = Object.fromEntries(
      Object.entries(aggregate.retiredProcesses ?? {}).map(([key, module]) => [
        key,
        formerlyOfModule(module),
      ]),
    );
    for (const { key, message } of reactionNameProblems({
      policies,
      processes,
      retiredProcesses,
    })) {
      problems.push({ path: `aggregates.${name}.policies.${key}`, message });
    }
  }
};

export interface MissingAggregateProblemFunction {
  (registry: Registry, aggregate: string, purpose: string): string;
}

// Why something cannot name, for `purpose`, an aggregate the registry has no current one of: a
// retired one's events stay as stored, which nothing projects or reacts to.
export const missingAggregateProblem: MissingAggregateProblemFunction = (
  registry,
  aggregate,
  purpose,
) =>
  aggregate in (registry.retiredAggregates ?? {})
    ? `the aggregate "${aggregate}" is retired, and nothing projects or reacts to a retired aggregate's events`
    : `there is no aggregate "${aggregate}" ${purpose}`;

const validateReadModel = (
  problems: Problem[],
  name: string,
  readModel: Registry["readModels"][string],
  registry: Registry,
): void => {
  const aggregates = registry.aggregates;
  const base = `readModels.${name}`;
  requireFunction(problems, readModel.view, `${base}.view`, "fields");
  for (const [aggregate, projections] of Object.entries(readModel.projections)) {
    const known = aggregate === BOUNDA_AGGREGATE || aggregate in aggregates;
    if (!known) {
      problems.push({
        path: `${base}.projections.${aggregate}`,
        message: missingAggregateProblem(registry, aggregate, "whose events to project"),
      });
    }
    const events = new Set<string>(eventTypesOf(aggregates, aggregate));
    const lineage = lineageOf(aggregates, aggregate);
    // By event, the key of the first projection named after one of its names.
    const named = new Map<string, string>();
    for (const [key, projection] of Object.entries(projections)) {
      const path = `${base}.projections.${aggregate}.${key}`;
      const read = readModel.literals?.projections?.[aggregate]?.[key];
      if (read !== undefined) requireAsRead(problems, path, "on", projection.on, read.on);
      requireFunction(problems, projection, path, "project");
      if (!known) continue;
      const triggers = projectionTriggers(key, projection);
      for (const message of onProblems(triggers)) problems.push({ path, message });
      for (const trigger of new Set(triggers)) {
        if (events.has(trigger)) continue;
        const of = lineage.get(trigger);
        if (of === undefined) {
          problems.push({
            path,
            message: `"${trigger}" is not an event of the aggregate "${aggregate}"; name the file after one or export "on"`,
          });
        } else if (of.retired) {
          problems.push({
            path,
            message:
              of.type === trigger
                ? `"${trigger}" is a retired event of the aggregate "${aggregate}", which nothing projects`
                : `"${trigger}" is now "${of.type}", a retired event of the aggregate "${aggregate}", which nothing projects`,
          });
        } else if (projection.on !== undefined) {
          // A file named after a former name projects the current event; "on" names it.
          const naming = {
            name: trigger,
            type: of.type,
            aggregate,
            reaction: "projection",
            named: triggers.includes(of.type),
          } as const;
          problems.push({
            path,
            message: of.merged ? mergedNameProblem(naming) : formerNameProblem(naming),
          });
        } else if (of.merged) {
          problems.push({
            path,
            message: mergedReactionProblem({
              name: trigger,
              type: of.type,
              aggregate,
              reaction: "projection",
            }),
          });
        }
      }
      // Files named after two names of one event both project it, which a rename left behind; an
      // "on" stays the way to project an event twice on purpose. One named after a merged name
      // is refused above.
      if (projection.on !== undefined || lineage.get(capitalize(key))?.merged === true) continue;
      for (const type of projectedTypes(key, projection, lineage)) {
        if (!events.has(type)) continue;
        const other = named.get(type);
        if (other === undefined) {
          named.set(type, key);
        } else {
          problems.push({
            path,
            message: `"${type}" is projected by ${base}.projections.${aggregate}.${other} too, named after another of its names; keep one of them`,
          });
        }
      }
    }
  }
  for (const [key, query] of Object.entries(readModel.queries)) {
    requireFunction(problems, query, `${base}.queries.${key}`, "handler");
    optionalFunction(problems, query, `${base}.queries.${key}`, "payload");
    optionalFunction(problems, query, `${base}.queries.${key}`, "repository");
  }
  requireImplementations(problems, readModel.ports, `${base}.ports`);
};

export interface ValidateRegistryFunction {
  <R extends Registry>(registry: R): R;
}

// Refuses a registry the app cannot run, first one without the generator's stamp, since every start
// passes through here; returns it with a frozen copy of the `on`, `formerly` and `merged` it
// compared, which every later build takes. The copy is what it compares: a module's value read
// again, through its iterator or a getter, may give other names.
export const validateRegistry: ValidateRegistryFunction = (given) => {
  checkGeneratedRegistry(given);
  const registry = checkedLiterals(given);
  const problems: Problem[] = [];
  for (const [name, aggregate] of Object.entries(registry.aggregates)) {
    validateAggregate(problems, name, aggregate);
  }
  validateAggregateNames(problems, registry);
  validateReactionNames(problems, registry);
  const commands: DeclaredCommand[] = Object.entries(registry.aggregates).flatMap(
    ([aggregate, entry]) =>
      Object.entries(entry.commands).map(([key, command]) => ({
        aggregate,
        key,
        formerly:
          command.upcasts === undefined ? undefined : Reflect.get(command.upcasts, "formerly"),
      })),
  );
  for (const { aggregate, key, message } of commandLineageProblems({ commands })) {
    problems.push({ path: `aggregates.${aggregate}.commands.${key}.upcasts`, message });
  }
  for (const [name, readModel] of Object.entries(registry.readModels)) {
    validateReadModel(problems, name, readModel, registry);
  }
  if (registry.audit !== undefined) {
    requireFunction(problems, registry.audit, "audit", "onPersonalDataAccess");
    requireFunction(problems, registry.audit, "audit", "onHostRejection");
  }
  if (problems.length > 0) {
    const details = problems.map((problem) => `  ${problem.path}: ${problem.message}`).join("\n");
    throw new ConfigurationError(`Invalid registry:\n${details}`);
  }
  return registry;
};
