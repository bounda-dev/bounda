import { z } from "zod";
import type { ResolvedConfig } from "../../config/types.ts";
import { parseDuration } from "../../contracts/duration.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  formerlyOf,
  formerNameProblem,
  lineageOf,
  mergedNameProblem,
  mergedReactionProblem,
  type NamingReaction,
} from "../../modules/lineage.ts";
import { capitalize, toKebabCase } from "../../modules/naming.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
import type { ProcessCorrelation, ProcessEntry } from "../../modules/process.ts";
import type { AggregateEntry, Registry } from "../../modules/registry.ts";
import type { AggregateRuntime, AggregatesRuntime, ShapeRuntime } from "../aggregate/runtime.ts";
import { readOrThrow } from "../aggregate/upcasting.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { restrictionBasisOf } from "../policy/build-policies.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import { deadlineFieldsOf, TIMEOUT_DEADLINE } from "./deadlines.ts";
import { compileProcessState } from "./state-schema.ts";

/**
 * What names a process of the app, current or retired, and what its instances are stored under.
 */
export interface ProcessLineage {
  // `<aggregate>.<key>`.
  readonly name: string;
  readonly aggregate: string;
  readonly key: string;
  /**
   * What the process's instances are stored and keyed under across renames of it or of its
   * aggregate, `<aggregate's identity>.<the identity of its key>`: the identity the store recorded
   * for each lineage; until one is recorded, the key of it the store holds instances under, else
   * the first of its `formerly`, or its key.
   */
  readonly identity: string;
  // The keys it had before within its aggregate, oldest first.
  readonly formerly: readonly string[];
}

export interface ProcessRuntime extends ProcessLineage {
  readonly startedBy: ReadonlySet<string>;
  readonly completedBy: ReadonlySet<string>;
  // How long an instance stays open, not one run of a handler: that is `handlerTimeoutMs`.
  readonly lifetimeMs: number;
  readonly handlerTimeoutMs: number;
  readonly initialState: object;
  readonly stateSchema: z.ZodType | null;
  // The schema version the lifecycle events that carry the state are written in.
  readonly stateVersion: number;
  /**
   * What the state schema marks with `personal()` and `person()`; `null` when it marks nothing.
   */
  readonly personal: PersonalMarks | null;
  readonly handlers: Readonly<Record<string, (args: Record<string, unknown>) => unknown>>;
  readonly deadlineFields: readonly string[];
  // Each name a deadline had before to the field it is now, from `state.upcast.ts`: what a deadline
  // reached or failed under it is read as.
  readonly renamedDeadlines: ReadonlyMap<string, string>;
  /**
   * Includes the `at-timeout.ts` handler under `timeout`, when there is one.
   */
  readonly deadlineHandlers: Readonly<Record<string, (args: Record<string, unknown>) => unknown>>;
  readonly ports: Readonly<Record<string, unknown>>;
  /**
   * The basis it processes restricted data on; `null` for a process whose steps on restricted data
   * wait for the lift.
   */
  readonly restricted: RestrictionBasis | null;
  /**
   * The id of the instance an event belongs to: what `correlate` says for it, the id field of an
   * event of another aggregate, or the event's `aggregateId` for the process's own aggregate;
   * `null` when the event belongs to none. Throws when `correlate` throws or either gives anything
   * but a non-empty string or `null`.
   */
  instanceOf(event: StoredEvent): string | null;
  /**
   * Whether `instanceOf` reads the event, as `correlate` and the id field do.
   */
  readsToRoute(event: StoredEvent): boolean;
}

/**
 * The processes of the app, current and retired.
 */
export interface ProcessLineages {
  readonly all: readonly ProcessLineage[];
  // Their instances' streams stay stored under their identity, read as stored.
  readonly retired: readonly ProcessLineage[];
}

export interface ProcessesRuntime extends ProcessLineages {
  readonly all: readonly ProcessRuntime[];
  // By every name of its lineage, each name its aggregate had with each key it had, its identity
  // among them, so a name copied before a rename finds it too.
  readonly byName: Readonly<Record<string, ProcessRuntime>>;
  /**
   * Keyed by qualified event type, `order.OrderPlaced`.
   */
  readonly byEvent: Readonly<Record<string, readonly ProcessRuntime[]>>;
}

type Correlator = (event: StoredEvent) => string | null;

type AppEvents = Readonly<Record<string, Readonly<Record<string, string>>>>;

const compileDeadlines = (
  path: string,
  entry: ProcessEntry,
  fields: readonly string[],
): ProcessRuntime["deadlineHandlers"] => {
  if (fields.includes(TIMEOUT_DEADLINE)) {
    throw new ConfigurationError(
      `${path}: the deadline "timeout" is reserved for config.timeout; give the field another name`,
    );
  }
  const handlers = entry.deadlines ?? {};
  for (const field of fields) {
    if (handlers[field] === undefined) {
      throw new ConfigurationError(
        `${path}: the deadline "${field}" has no handler; add at-${toKebabCase(field)}.ts to the process`,
      );
    }
  }
  for (const field of Object.keys(handlers)) {
    if (field !== TIMEOUT_DEADLINE && !fields.includes(field)) {
      throw new ConfigurationError(
        `${path}: at-${toKebabCase(field)}.ts handles "${field}", which the state does not declare with deadline(); a deadline() wrapped in .describe(), .optional() or the like no longer counts`,
      );
    }
  }
  return Object.fromEntries(
    Object.entries(handlers).map(([field, handler]) => [
      field,
      handler.handler as ProcessRuntime["handlers"][string],
    ]),
  );
};

// Throws `ConfigurationError` unless each target is a deadline of the state now and no former
// name is: a lifecycle event that names one would be read as either.
const compileRenamedDeadlines = (
  path: string,
  entry: ProcessEntry,
  fields: readonly string[],
): ProcessRuntime["renamedDeadlines"] => {
  const renamed = new Map(Object.entries(entry.stateUpcasts?.deadlines ?? {}));
  for (const [former, field] of renamed) {
    if (former === TIMEOUT_DEADLINE) {
      throw new ConfigurationError(
        `${path}: state.upcast.ts renames the deadline "timeout", which is config.timeout, no deadline() of the state: it keeps its name`,
      );
    }
    if (fields.includes(former)) {
      throw new ConfigurationError(
        `${path}: state.upcast.ts renames the deadline "${former}", which is a deadline() of the state now: name only the ones it had before`,
      );
    }
    if (!fields.includes(field)) {
      throw new ConfigurationError(
        `${path}: state.upcast.ts renames the deadline "${former}" to "${field}", which is no deadline() of the state now`,
      );
    }
  }
  return renamed;
};

interface FormerName {
  readonly now: string;
  readonly aggregate: string;
  // The current name, or that of the retired event it became, unqualified.
  readonly type: string;
  readonly retired: boolean;
  readonly merged: boolean;
}

// The qualified event types of the app: those a process can name, those the app retired, and
// the former and merged names of either, with what each is now.
interface KnownEvents {
  readonly current: ReadonlySet<string>;
  readonly retired: ReadonlySet<string>;
  readonly former: ReadonlyMap<string, FormerName>;
  readonly retiredAggregates: ReadonlySet<string>;
}

const retiredEvent = (path: string, qualified: string): ConfigurationError =>
  new ConfigurationError(`${path}: "${qualified}" is a retired event, which nothing reacts to`);

const retiredAggregate = (path: string, aggregate: string): ConfigurationError =>
  new ConfigurationError(
    `${path}: the aggregate "${aggregate}" is retired, and nothing reacts to a retired aggregate's events`,
  );

// What a name a config or `correlate` gives is refused for, `null` for a current event: a typed
// config never names a retired or former one, so it is told what that is now. `names` holds the
// others its list of the config, or the `correlate`, gives.
const refusalOf = (
  path: string,
  name: string,
  known: KnownEvents,
  reaction: Extract<NamingReaction, "process" | "correlate">,
  names: readonly string[],
): ConfigurationError | null => {
  if (known.current.has(name)) return null;
  if (known.retired.has(name)) return retiredEvent(path, name);
  const former = known.former.get(name);
  const aggregate = name.slice(0, Math.max(name.indexOf("."), 0));
  if (former === undefined && known.retiredAggregates.has(aggregate)) {
    return retiredAggregate(path, aggregate);
  }
  if (former === undefined) {
    return new ConfigurationError(
      `${path}: "${name}" is not an event of the app; name events as events.<aggregate>.<Event>`,
    );
  }
  if (former.retired) {
    return new ConfigurationError(
      `${path}: "${name}" is now "${former.now}", a retired event, which nothing reacts to`,
    );
  }
  const naming = {
    name: name.slice(former.aggregate.length + 1),
    type: former.type,
    aggregate: former.aggregate,
    reaction,
    named: names.includes(former.now),
  };
  return new ConfigurationError(
    `${path}: ${former.merged ? mergedNameProblem(naming) : formerNameProblem(naming)}`,
  );
};

const knownEvents = (
  path: string,
  names: readonly string[],
  known: KnownEvents,
): ReadonlySet<string> => {
  for (const name of names) {
    const refused = refusalOf(path, name, known, "process", names);
    if (refused !== null) throw refused;
  }
  return new Set(names);
};

// The event key of the handler a process has for each current event of a source, named after it
// or a former name of it.
const handledBy = (
  source: string,
  byEvent: ProcessEntry["handlers"][string],
  known: KnownEvents,
): ReadonlyMap<string, string> => {
  const keys = new Map<string, string>();
  for (const eventKey of Object.keys(byEvent)) {
    const named = qualifiedEventType(source, capitalize(eventKey));
    const former = known.former.get(named);
    if (former?.merged === true) continue;
    const qualified = former?.now ?? named;
    if (known.current.has(qualified) && !keys.has(qualified)) keys.set(qualified, eventKey);
  }
  return keys;
};

// A handler's file names the event it takes; one named after a former name takes the current
// event, so renaming an event leaves its handlers as they are, but one named after a merged name
// would take every event of the type it was merged into.
const compileHandlers = (
  path: string,
  entry: ProcessEntry,
  known: KnownEvents,
): ProcessRuntime["handlers"] => {
  const handlers: Record<string, ProcessRuntime["handlers"][string]> = {};
  const files: Record<string, string> = {};
  for (const [source, byEvent] of Object.entries(entry.handlers)) {
    if (known.retiredAggregates.has(source))
      throw retiredAggregate(`${path}.handlers.${source}`, source);
    const kept = handledBy(source, byEvent, known);
    for (const [eventKey, handler] of Object.entries(byEvent)) {
      const at = `${path}.handlers.${source}.${eventKey}`;
      const named = qualifiedEventType(source, capitalize(eventKey));
      const former = known.former.get(named);
      if (known.retired.has(named)) throw retiredEvent(at, named);
      if (former?.retired === true) {
        throw new ConfigurationError(
          `${at}: "${named}" is now "${former.now}", a retired event, which nothing reacts to`,
        );
      }
      if (former?.merged === true) {
        throw new ConfigurationError(
          `${at}: ${mergedReactionProblem({
            name: capitalize(eventKey),
            type: former.type,
            aggregate: source,
            reaction: "handler",
            handledBy: kept.get(former.now),
          })}`,
        );
      }
      const qualified = former?.now ?? named;
      if (!known.current.has(qualified)) {
        throw new ConfigurationError(`${at}: "${qualified}" is not an event of the app`);
      }
      const other = files[qualified];
      if (other !== undefined) {
        throw new ConfigurationError(
          `${at}: "${qualified}" is handled by ${path}.handlers.${source}.${other} too; keep one of them`,
        );
      }
      files[qualified] = eventKey;
      handlers[qualified] = handler.handler as ProcessRuntime["handlers"][string];
    }
  }
  return handlers;
};

const isCorrelation = (value: unknown): value is ProcessCorrelation =>
  typeof value === "object" &&
  value !== null &&
  typeof Reflect.get(value, "event") === "string" &&
  typeof Reflect.get(value, "correlate") === "function";

const compileCorrelate = (
  path: string,
  entry: ProcessEntry,
  events: AppEvents,
  known: KnownEvents,
): Record<string, Correlator> => {
  const { correlate } = entry.module;
  if (correlate === undefined) return {};
  if (typeof correlate !== "function") {
    throw new ConfigurationError(
      `${path}: correlate must be a function of { from } returning from.<aggregate>.<Event>(…) for each event`,
    );
  }
  const from = Object.fromEntries(
    Object.entries(events).map(([aggregate, byType]) => [
      aggregate,
      Object.fromEntries(
        Object.entries(byType).map(([type, qualified]) => [
          type,
          (correlator: Correlator): ProcessCorrelation => ({
            event: qualified,
            correlate: correlator,
          }),
        ]),
      ),
    ]),
  );
  let declared: unknown;
  try {
    declared = (correlate as (args: { readonly from: object }) => unknown)({ from });
  } catch (error) {
    throw new ConfigurationError(
      `${path}.correlate failed: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  if (!Array.isArray(declared) || !declared.every(isCorrelation)) {
    throw new ConfigurationError(
      `${path}.correlate: return a list of from.<aggregate>.<Event>(…), one for each event`,
    );
  }
  const correlators: Record<string, Correlator> = {};
  const correlated = declared.map(({ event }) => event);
  for (const { event, correlate: correlator } of declared) {
    const refused = refusalOf(`${path}.correlate`, event, known, "correlate", correlated);
    if (refused !== null) throw refused;
    if (correlators[event] !== undefined) {
      throw new ConfigurationError(`${path}.correlate: "${event}" is correlated twice`);
    }
    correlators[event] = correlator as Correlator;
  }
  return correlators;
};

type IdFieldRoute = { readonly correlate: Correlator } | { readonly refused: string };

// An event of another aggregate whose payload schema declares the id field of the process's
// aggregate belongs to the instance it names, and to none when it is null or empty. Any other
// value goes on as it is, for `instanceOf` to refuse. Only a plain object schema says what is
// stored: a transform's output, which is, cannot be read from it.
const byIdField = (
  aggregates: AggregatesRuntime,
  aggregate: string,
  qualified: string,
): IdFieldRoute => {
  const field = aggregates.byName[aggregate]?.aggregateIdField;
  const [source = "", type = ""] = qualified.split(".");
  const schema = aggregates.byName[source]?.eventsByType[type]?.schema ?? null;
  const correlateIt = `say which instance it belongs to with from.${qualified}(…) in correlate`;
  if (schema !== null && !(schema instanceof z.ZodObject)) {
    return {
      refused: `its payload schema is not a plain z.object, so its "${field}" cannot be read; ${correlateIt}`,
    };
  }
  if (field === undefined || schema === null || !(field in schema.shape)) {
    return { refused: `give its payload "${field}" or ${correlateIt}` };
  }
  return {
    correlate: (event) => {
      const id: unknown = Reflect.get(event.payload as object, field);
      return id === null || id === undefined || id === "" ? null : (id as string);
    },
  };
};

const buildProcess = (
  aggregate: string,
  key: string,
  entry: ProcessEntry,
  events: AppEvents,
  known: KnownEvents,
  config: ResolvedConfig,
  aggregates: AggregatesRuntime,
): ProcessRuntime => {
  const path = `aggregates.${aggregate}.processes.${key}`;
  const declared = (
    entry.module.config as (args: {
      events: Readonly<Record<string, Readonly<Record<string, string>>>>;
    }) => ReturnType<ProcessEntry["module"]["config"]>
  )({ events });
  const state = compileProcessState(path, entry);
  // Built from the same registry: the aggregate holds the history of every process's state.
  const { processStates } = aggregates.byName[aggregate] as AggregateRuntime;
  const deadlineFields = deadlineFieldsOf(state.schema);
  const startedBy = knownEvents(path, declared.startedBy, known);
  const completedBy = knownEvents(path, declared.completedBy ?? [], known);
  const handlers = compileHandlers(path, entry, known);
  const correlate = compileCorrelate(path, entry, events, known);
  const own = (qualified: string): boolean => qualified.startsWith(`${aggregate}.`);
  for (const qualified of new Set([...startedBy, ...completedBy, ...Object.keys(handlers)])) {
    if (own(qualified) || correlate[qualified] !== undefined) continue;
    const route = byIdField(aggregates, aggregate, qualified);
    if ("refused" in route) {
      throw new ConfigurationError(
        `${path}: "${qualified}" comes from another aggregate; ${route.refused}`,
      );
    }
    correlate[qualified] = route.correlate;
  }
  return {
    ...processLineageOf(aggregates, aggregate, key, entry.module),
    startedBy,
    completedBy,
    lifetimeMs:
      declared.timeout === undefined
        ? config.forAggregate(aggregate).processes.timeoutMs
        : parseDuration(declared.timeout),
    handlerTimeoutMs: config.forAggregate(aggregate).processes.handlerTimeoutMs,
    initialState: state.initial,
    stateSchema: state.schema,
    stateVersion: (processStates[key] as ShapeRuntime).schemaVersion,
    personal: state.personal,
    handlers,
    deadlineFields,
    deadlineHandlers: compileDeadlines(path, entry, deadlineFields),
    renamedDeadlines: compileRenamedDeadlines(path, entry, deadlineFields),
    ports: aggregates.byName[aggregate]?.ports ?? {},
    restricted: restrictionBasisOf(path, entry.module.restricted),
    readsToRoute: (event) =>
      correlate[qualifiedEventType(event.aggregateType, event.type)] !== undefined,
    instanceOf: (event) => {
      const qualified = qualifiedEventType(event.aggregateType, event.type);
      const correlator = correlate[qualified];
      if (correlator === undefined) {
        return event.aggregateType === aggregate ? event.aggregateId : null;
      }
      readOrThrow(event);
      const instanceId: unknown = correlator(event);
      if (instanceId === null || (typeof instanceId === "string" && instanceId !== "")) {
        return instanceId;
      }
      const returned = JSON.stringify(instanceId) ?? String(instanceId);
      throw new ConfigurationError(
        `${path}.correlate returned ${returned} for ${qualified} ${event.id}; expected the id of the ${aggregate} it belongs to, or null`,
      );
    },
  };
};

export interface BuildProcessesArgs {
  readonly registry: Registry;
  readonly aggregates: AggregatesRuntime;
  readonly config: ResolvedConfig;
}

export interface BuildProcessesFunction {
  (args: BuildProcessesArgs): ProcessesRuntime;
}

/**
 * An event of another aggregate that a process listens to belongs to the instance its payload's
 * id field names, unless `correlate` says otherwise; one with neither is a configuration error.
 */
export const buildProcesses: BuildProcessesFunction = ({ registry, aggregates, config }) => {
  const qualified = (keys: (entry: AggregateEntry) => readonly string[]): AppEvents =>
    Object.fromEntries(
      Object.entries(registry.aggregates).map(([aggregate, entry]) => [
        aggregate,
        Object.fromEntries(
          keys(entry).map((eventKey) => [
            capitalize(eventKey),
            qualifiedEventType(aggregate, capitalize(eventKey)),
          ]),
        ),
      ]),
    );
  const typesOf = (events: AppEvents): ReadonlySet<string> =>
    new Set(Object.values(events).flatMap((byType) => Object.values(byType)));
  const current = qualified((entry) => Object.keys(entry.events));
  const retired = qualified((entry) => Object.keys(entry.retired ?? {}));
  const formerly: Record<string, Record<string, string>> = {};
  const former = new Map<string, FormerName>();
  for (const aggregate of Object.keys(registry.aggregates)) {
    for (const [name, of] of lineageOf(registry.aggregates, aggregate)) {
      if (name === of.type) continue;
      const qualifiedName = qualifiedEventType(aggregate, name);
      formerly[aggregate] = { ...formerly[aggregate], [name]: qualifiedName };
      former.set(qualifiedName, {
        now: qualifiedEventType(aggregate, of.type),
        aggregate,
        type: of.type,
        retired: of.retired,
        merged: of.merged,
      });
    }
  }
  const known: KnownEvents = {
    current: typesOf(current),
    retired: typesOf(retired),
    former,
    retiredAggregates: new Set(Object.keys(registry.retiredAggregates ?? {})),
  };
  // A config that names a retired or former event, which typing keeps it from, is told what it is
  // now rather than handed `undefined`.
  const events: AppEvents = Object.fromEntries(
    Object.entries(current).map(([aggregate, byType]) => [
      aggregate,
      { ...formerly[aggregate], ...retired[aggregate], ...byType },
    ]),
  );
  const all = Object.entries(registry.aggregates).flatMap(([aggregate, entry]) =>
    Object.entries(entry.processes).map(([key, process]) =>
      buildProcess(aggregate, key, process, events, known, config, aggregates),
    ),
  );
  const byEvent: Record<string, ProcessRuntime[]> = {};
  for (const process of all) {
    const interested = new Set([
      ...process.startedBy,
      ...process.completedBy,
      ...Object.keys(process.handlers),
    ]);
    for (const qualified of interested) {
      byEvent[qualified] = [...(byEvent[qualified] ?? []), process];
    }
  }
  return {
    all,
    byName: processesByEveryName(aggregates, all),
    retired: processLineagesOf({ registry, aggregates }).retired,
    byEvent,
  };
};

// What names a process of `aggregate` and keys its streams, before the store says otherwise.
const processLineageOf = (
  aggregates: Pick<AggregatesRuntime, "byName">,
  aggregate: string,
  key: string,
  module: { readonly formerly?: unknown },
): ProcessLineage => {
  const formerly = formerlyOf(module);
  return {
    name: `${aggregate}.${key}`,
    aggregate,
    key,
    identity: `${aggregates.byName[aggregate]?.identity ?? aggregate}.${formerly[0] ?? key}`,
    formerly,
  };
};

export interface ProcessLineagesOfArgs {
  readonly registry: Registry;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface ProcessLineagesOfFunction {
  (args: ProcessLineagesOfArgs): ProcessLineages;
}

// The lineage of every process of the registry, without building it: for what reads the store
// without running them.
export const processLineagesOf: ProcessLineagesOfFunction = ({ registry, aggregates }) => {
  const of = (field: "processes" | "retiredProcesses"): readonly ProcessLineage[] =>
    Object.entries(registry.aggregates).flatMap(([aggregate, entry]) =>
      Object.entries(entry[field] ?? {}).map(([key, process]) =>
        processLineageOf(
          aggregates,
          aggregate,
          key,
          "module" in process ? process.module : process,
        ),
      ),
    );
  return { all: of("processes"), retired: of("retiredProcesses") };
};

export interface WithProcessIdentitiesFunction {
  (
    processes: ProcessesRuntime,
    aggregates: Pick<AggregatesRuntime, "byName">,
    identities: ReadonlyMap<string, string>,
  ): ProcessesRuntime;
}

// The processes with the identities `identities` gives by name, those it lacks as they are.
export const withProcessIdentities: WithProcessIdentitiesFunction = (
  processes,
  aggregates,
  identities,
) => {
  const renewed = <T extends ProcessLineage>(process: T): T => {
    const identity = identities.get(process.name) ?? process.identity;
    return identity === process.identity ? process : { ...process, identity };
  };
  const all = new Map(processes.all.map((process) => [process, renewed(process)]));
  const now = (process: ProcessRuntime): ProcessRuntime => all.get(process) ?? process;
  return {
    ...processes,
    all: [...all.values()],
    byName: processesByEveryName(aggregates, [...all.values()]),
    retired: processes.retired.map(renewed),
    byEvent: Object.fromEntries(
      Object.entries(processes.byEvent).map(([type, interested]) => [type, interested.map(now)]),
    ),
  };
};

export interface ResolvedProcessLineagesFunction {
  (processes: ProcessLineages, identities: ReadonlyMap<string, string>): ProcessLineages;
}

// The lineages with the identities `identities` gives by name, those it lacks as they are.
export const resolvedProcessLineages: ResolvedProcessLineagesFunction = (processes, identities) => {
  const resolved = (process: ProcessLineage): ProcessLineage => ({
    ...process,
    identity: identities.get(process.name) ?? process.identity,
  });
  return { all: processes.all.map(resolved), retired: processes.retired.map(resolved) };
};

export interface ProcessesByEveryNameFunction {
  <T extends ProcessLineage>(
    aggregates: Pick<AggregatesRuntime, "byName">,
    all: readonly T[],
  ): Readonly<Record<string, T>>;
}

// Each by every name its aggregate had with every key it had, its own name winning over another's
// former one, which boot refuses anyway.
export const processesByEveryName: ProcessesByEveryNameFunction = (aggregates, all) =>
  Object.fromEntries([
    ...all.flatMap((process) => {
      const owner = aggregates.byName[process.aggregate];
      const names = [process.aggregate, ...(owner?.formerly ?? [])];
      return names.flatMap((name) =>
        [process.key, ...process.formerly].map((key) => [`${name}.${key}`, process] as const),
      );
    }),
    ...all.map((process) => [process.identity, process] as const),
    ...all.map((process) => [process.name, process] as const),
  ]);
