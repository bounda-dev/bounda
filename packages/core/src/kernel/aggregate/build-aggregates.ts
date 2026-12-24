import { z } from "zod";
import type { ResolvedConfig } from "../../config/types.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { createEventBuilders } from "../../modules/event.ts";
import { formerlyOf, lineageOf } from "../../modules/lineage.ts";
import { capitalize } from "../../modules/naming.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import { notPersonal, person, personal } from "../../modules/personal.ts";
import type { AggregateEntry, Registry } from "../../modules/registry.ts";
import { categoryNamesOf } from "../personal-data/categories.ts";
import { personalMarksOf } from "../personal-data/marks.ts";
import { NO_STORED_MARKS } from "../personal-data/stored-marks.ts";
import type { ModulePorts } from "../ports/ports.ts";
import { PROCESS_STATE_TYPES, processOfStream } from "../process/lifecycle.ts";
import { compileProcessState } from "../process/state-schema.ts";
import type {
  AggregateLineage,
  AggregateRuntime,
  AggregateSnapshotRuntime,
  AggregatesRuntime,
  CommandOf,
  CommandRuntime,
  EventRuntime,
  ShapeRuntime,
} from "./runtime.ts";

// One `personal` marks both: only its type tells an event's field, read as `null` once its person
// is forgotten, from a command's, which never runs then.
export const schemaArgs = { z, personal, person, notPersonal } as EventPayloadArgs &
  CommandPayloadArgs;

const compileSchema = (
  payload: ((args: EventPayloadArgs & CommandPayloadArgs) => unknown) | undefined,
  path: string,
): z.ZodType | null => {
  if (payload === undefined) return null;
  const schema = payload(schemaArgs);
  if (!(schema instanceof z.ZodType)) {
    throw new ConfigurationError(`${path}: payload must return a Zod schema`);
  }
  return schema;
};

const buildEvents = (name: string, entry: AggregateEntry): Record<string, EventRuntime> =>
  Object.fromEntries(
    Object.entries(entry.events).map(([key, module]) => {
      const upcasts = entry.upcasts?.[key]?.upcasts ?? [];
      const path = `aggregates.${name}.events.${key}`;
      const schema = compileSchema(module.payload, path);
      return [
        key,
        {
          key,
          type: capitalize(key),
          schema,
          begin: (module.begin ?? null) as EventRuntime["begin"],
          evolve: (module.evolve ?? null) as EventRuntime["evolve"],
          upcasts,
          schemaVersion: upcasts.length + 1,
          personal: personalMarksOf({ schema, path }),
        },
      ];
    }),
  );

const buildCommands = (name: string, entry: AggregateEntry): Record<string, CommandRuntime> =>
  Object.fromEntries(
    Object.entries(entry.commands).map(([key, command]) => {
      const path = `aggregates.${name}.commands.${key}`;
      const schema = compileSchema(command.module.payload, path);
      const upcasts = command.upcasts?.upcasts ?? [];
      const formerly = formerlyOf(command.upcasts);
      const type = capitalize(key);
      return [
        key,
        {
          key,
          type,
          schema,
          handler: command.module.handler as CommandRuntime["handler"],
          rejections: (command.module.rejections ?? null) as CommandRuntime["rejections"],
          personal: personalMarksOf({ schema, path }),
          upcasts,
          schemaVersion: upcasts.length + 1,
          formerly,
          identity: formerly[0] ?? type,
        },
      ];
    }),
  );

const buildSnapshot = (
  name: string,
  entry: AggregateEntry,
  config: ResolvedConfig | undefined,
): AggregateSnapshotRuntime | null => {
  const settings = config?.forAggregate(name).snapshot ?? null;
  if (settings === null) return null;
  if (entry.stateFingerprint === undefined) {
    throw new ConfigurationError(
      `runtime.overrides.${name}.snapshot: the registry has no state fingerprint for "${name}"; run bounda generate`,
    );
  }
  return {
    every: settings.every,
    verify: settings.verify,
    fingerprint: `${entry.stateFingerprint}:${settings.version}`,
  };
};

const buildAggregate = (
  name: string,
  entry: AggregateEntry,
  ports: Readonly<Record<string, unknown>>,
  config: ResolvedConfig | undefined,
): AggregateRuntime => {
  const events = buildEvents(name, entry);
  const formerly = formerlyOf(entry.state);
  return {
    name,
    identity: formerly[0] ?? name,
    formerly,
    aggregateIdField: entry.state?.aggregateId ?? `${name}Id`,
    initialState: entry.state?.initialState ?? {},
    opensWithBegin: Object.values(events).some((event) => event.begin !== null),
    snapshot: buildSnapshot(name, entry, config),
    events,
    eventsByType: Object.fromEntries(Object.values(events).map((event) => [event.type, event])),
    retired: new Set(Object.keys(entry.retired ?? {}).map(capitalize)),
    retiredProcesses: new Set(
      Object.entries(entry.retiredProcesses ?? {}).flatMap(([key, module]) => [
        key,
        ...formerlyOf(module),
      ]),
    ),
    lineage: lineageOf({ [name]: entry }, name),
    eventBuilders: createEventBuilders(entry.events) as AggregateRuntime["eventBuilders"],
    ports,
    commands: buildCommands(name, entry),
    processStates: processStatesOf(name, entry),
  };
};

// Each process's state under every key of its lineage, its current one first, as `byEveryName`
// keys an aggregate: a stream named before a rename, as a seed or a redaction recorded by code
// from before it names it, finds the state's history too.
const processStatesOf = (
  name: string,
  entry: AggregateEntry,
): AggregateRuntime["processStates"] => {
  const states = Object.entries(entry.processes).map(([key, process]) => {
    const upcasts = process.stateUpcasts?.upcasts ?? [];
    const { schema, personal } = compileProcessState(
      `aggregates.${name}.processes.${key}`,
      process,
    );
    const state: ShapeRuntime = { upcasts, schemaVersion: upcasts.length + 1, schema, personal };
    return { key, formerly: formerlyOf(process.module), state };
  });
  const current = new Set(states.map(({ key }) => key));
  return Object.fromEntries([
    ...states.map(({ key, state }) => [key, state] as const),
    ...states.flatMap(({ formerly, state }) =>
      formerly.filter((key) => !current.has(key)).map((key) => [key, state] as const),
    ),
  ]);
};

export interface EveryProcessStateFunction {
  (
    aggregate: Pick<AggregateRuntime, "processStates">,
  ): readonly (readonly [key: string, state: ShapeRuntime])[];
}

// Each process's state once, under its current key: `processStates` holds it under every key of
// its lineage.
export const everyProcessState: EveryProcessStateFunction = ({ processStates }) => {
  const seen = new Set<ShapeRuntime>();
  return Object.entries(processStates).filter(([, state]) => {
    if (seen.has(state)) return false;
    seen.add(state);
    return true;
  });
};

export interface BuildAggregatesArgs {
  readonly registry: Registry;
  /**
   * What `createPorts` built; an aggregate missing here gets no ports.
   */
  readonly ports: ModulePorts;
  /**
   * Where the snapshot settings come from; left out, no aggregate takes snapshots.
   */
  readonly config?: ResolvedConfig;
}

export interface BuildAggregatesFunction {
  (args: BuildAggregatesArgs): AggregatesRuntime;
}

export interface IndexCommandsFunction {
  (all: readonly AggregateRuntime[]): Pick<AggregatesRuntime, "commandsByType" | "commandLineage">;
}

/**
 * The aggregates' commands by type and by every name they may be stored under, a current name
 * winning over a former one, which `validateRegistry` refuses anyway. Command type names must be
 * unique across aggregates, since `app.commands` is one flat namespace.
 */
export const indexCommands: IndexCommandsFunction = (all) => {
  const commandsByType: Record<string, CommandOf> = {};
  const commandLineage = new Map<string, CommandOf>();
  for (const aggregate of all) {
    for (const command of Object.values(aggregate.commands)) {
      const existing = commandsByType[command.type];
      if (existing !== undefined) {
        throw new ConfigurationError(
          `Command "${command.type}" is defined in both "${existing.aggregate.name}" and "${aggregate.name}"`,
        );
      }
      commandsByType[command.type] = { aggregate, command };
      for (const name of command.formerly) commandLineage.set(name, { aggregate, command });
    }
  }
  for (const [type, of] of Object.entries(commandsByType)) commandLineage.set(type, of);
  return { commandsByType, commandLineage };
};

export const buildAggregates: BuildAggregatesFunction = ({ registry, ports, config }) => {
  const all = Object.entries(registry.aggregates).map(([name, entry]) =>
    buildAggregate(name, entry, ports[name] ?? {}, config),
  );
  return {
    byName: byEveryName(all),
    retiredAggregates: Object.entries(registry.retiredAggregates ?? {}).map(([name, { state }]) => {
      const formerly = formerlyOf(state);
      return { name, identity: formerly[0] ?? name, formerly };
    }),
    ...indexCommands(all),
    storedMarks: NO_STORED_MARKS,
    // Until a store's lineages say otherwise, as `withStreamNames` has them.
    storedStream: (aggregateType) => aggregateType,
    categories: new Set(categoryNamesOf(registry)),
  };
};

export interface ByEveryNameFunction {
  <
    T extends {
      readonly name: string;
      readonly identity: string;
      readonly formerly: readonly string[];
    },
  >(
    all: readonly T[],
  ): Readonly<Record<string, T>>;
}

// Each by every name of its lineage, under its current name first, so the first key `everyAggregate`
// meets it under is that; a former name another one has now, which boot refuses, is left out.
export const byEveryName: ByEveryNameFunction = (all) => {
  const current = new Set(all.map(({ name }) => name));
  return Object.fromEntries([
    ...all.map((one) => [one.name, one] as const),
    ...all.flatMap((one) =>
      [one.identity, ...one.formerly]
        .filter((name) => !current.has(name))
        .map((name) => [name, one] as const),
    ),
  ]);
};

export interface EveryAggregateFunction {
  <T extends object>(aggregates: { readonly byName: Readonly<Record<string, T>> }): readonly T[];
}

// Each aggregate once: `byName` holds it under every name of its lineage.
export const everyAggregate: EveryAggregateFunction = ({ byName }) => [
  ...new Set(Object.values(byName)),
];

export interface AggregateNamedFunction {
  (
    aggregates: Pick<AggregatesRuntime, "byName"> &
      Partial<Pick<AggregatesRuntime, "retiredAggregates">>,
    name: string,
  ): AggregateLineage | undefined;
}

// The aggregate, current or retired, that any name of its lineage names.
export const aggregateNamed: AggregateNamedFunction = (aggregates, name) =>
  aggregates.byName[name] ??
  (aggregates.retiredAggregates ?? []).find(
    (aggregate) =>
      aggregate.name === name || aggregate.identity === name || aggregate.formerly.includes(name),
  );

export interface IsRetiredTypeFunction {
  (
    aggregates: Pick<AggregatesRuntime, "byName"> &
      Partial<Pick<AggregatesRuntime, "retiredAggregates">>,
    aggregateType: string,
    type: string,
  ): boolean;
}

export interface IsRetiredProcessFunction {
  (
    aggregates: Pick<AggregatesRuntime, "byName"> &
      Partial<Pick<AggregatesRuntime, "retiredAggregates">>,
    process: string,
  ): boolean;
}

// Whether `<aggregate>.<key>`, by any name of either, is a process its aggregate retired, or one of
// an aggregate the app retired.
export const isRetiredProcess: IsRetiredProcessFunction = (aggregates, process) => {
  const dot = process.indexOf(".");
  if (dot < 0) return false;
  const owner = aggregates.byName[process.slice(0, dot)];
  return owner === undefined
    ? aggregateNamed(aggregates, process.slice(0, dot)) !== undefined
    : owner.retiredProcesses.has(process.slice(dot + 1));
};

// A type no schema marks any more, which the sets the store recorded mark instead: one its
// aggregate retired, any of an aggregate the app retired, and a lifecycle event that carries the
// state of a retired process.
export const isRetiredType: IsRetiredTypeFunction = (aggregates, aggregateType, type) => {
  const process = processOfStream(aggregateType);
  if (process !== null) {
    return PROCESS_STATE_TYPES.has(type) && isRetiredProcess(aggregates, process);
  }
  const aggregate = aggregates.byName[aggregateType];
  return aggregate === undefined
    ? aggregateNamed(aggregates, aggregateType) !== undefined
    : aggregate.retired.has(type);
};
