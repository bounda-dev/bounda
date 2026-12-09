import { codePointOrder } from "../../adapter/sql/order.ts";
import type { LineageName, StoredEventType } from "../../adapter/storage/event-store.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  RUNTIME_SCHEMA_VERSION,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../../modules/bounda-events.ts";
import { toKebabCase } from "../../modules/naming.ts";
import { fieldCategory } from "../personal-data/marks.ts";
import { lifecycleStateOf } from "../personal-data/process-state.ts";
import type { StoredMarks } from "../personal-data/stored-marks.ts";
import { unsettledFields } from "../personal-data/stored-marks.ts";
import { PROCESS_EVENTS, PROCESS_STATE_EVENTS, processOfStream } from "../process/lifecycle.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { RUNTIME_EVENT_TYPES } from "../system-events.ts";
import { typeOfStored } from "./lineage.ts";
import type { AggregateRuntime, AggregatesRuntime, ShapeRuntime } from "./runtime.ts";
import { EVENT_LINEAGE, type StoredLineage } from "./stored-lineage.ts";

const BOUNDA_TYPES: ReadonlySet<string> = new Set(
  RUNTIME_EVENT_TYPES.filter((type) => type !== SCHEDULED_COMMAND_FAILED_EVENT),
);

const PROCESS_TYPES: ReadonlySet<string> = new Set(Object.values(PROCESS_EVENTS));

const STATE_TYPES: ReadonlySet<string> = new Set(PROCESS_STATE_EVENTS);

export interface KnownVersionArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly aggregateType: string;
  readonly type: string;
}

export interface ProcessStateHistoryFunction {
  (aggregates: Pick<AggregatesRuntime, "byName">, aggregateType: string): ShapeRuntime | null;
}

// The state of the process whose instances the stream holds; `null` for an aggregate's stream,
// and for a process the registry does not have.
export const processStateHistory: ProcessStateHistoryFunction = (aggregates, aggregateType) => {
  const process = processOfStream(aggregateType);
  if (process === null) return null;
  const dot = process.indexOf(".");
  return aggregates.byName[process.slice(0, dot)]?.processStates[process.slice(dot + 1)] ?? null;
};

export interface StateHistoryOfFunction {
  (args: KnownVersionArgs): ShapeRuntime | null;
}

// `null` for a kind of event that carries no process state.
export const stateHistoryOf: StateHistoryOfFunction = ({ aggregates, aggregateType, type }) =>
  STATE_TYPES.has(type) ? processStateHistory(aggregates, aggregateType) : null;

export interface ShapeRuntimeOfArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly event: Pick<StoredEvent, "aggregateType" | "type" | "metadata">;
}

export interface ShapeRuntimeOfFunction {
  (args: ShapeRuntimeOfArgs): ShapeRuntime | null;
}

// What this code reads a stored event's fields in, in the shape its schema version names: its
// event's module, under any name of its lineage, or its process's state. `null` for the runtime's
// own events, a retired type, and those of an aggregate or a process this code does not have.
export const shapeRuntimeOf: ShapeRuntimeOfFunction = ({ aggregates, event }) => {
  const { aggregateType, type } = event;
  if (processOfStream(aggregateType) !== null) {
    return stateHistoryOf({ aggregates, aggregateType, type });
  }
  if (event.metadata.system) return null;
  const current = typeOfStored({ aggregates, aggregateType, type });
  return aggregates.byName[aggregateType]?.eventsByType[current] ?? null;
};

export interface HolderOfFunction {
  (event: Pick<StoredEvent, "aggregateType" | "payload">): Readonly<Record<string, unknown>> | null;
}

// Where the fields `shapeRuntimeOf` reads sit: the payload, or the state a process's lifecycle
// event carries; `null` where that is no record.
export const holderOf: HolderOfFunction = ({ aggregateType, payload }) => {
  if (processOfStream(aggregateType) !== null) return lifecycleStateOf(payload);
  return isRecord(payload) ? payload : null;
};

export interface WithHolderFunction {
  (event: Pick<StoredEvent, "aggregateType" | "payload">, holder: unknown): unknown;
}

// The payload with `holder` put where `holderOf` found the fields.
export const withHolder: WithHolderFunction = ({ aggregateType, payload }, holder) =>
  processOfStream(aggregateType) === null ? holder : { ...(payload as object), state: holder };

export interface KnownVersionFunction {
  (args: KnownVersionArgs): number | null;
}

/**
 * The newest schema version this code reads a kind of event in, `null` for a kind it has no
 * module for: the runtime's own events, and a process's lifecycle events, are read in the one
 * version the runtime writes them in, but for those that carry the process's state, read in the
 * state's, and in any version for a process the registry does not have; a type stored under a
 * former or merged name in its event's. The aggregate type and the type alone tell whose a kind
 * is, as the catalogue keeps it, since no event of the app can be named `ScheduledCommandFailed`,
 * nor formerly or merged.
 */
export const knownVersionOf: KnownVersionFunction = ({ aggregates, aggregateType, type }) => {
  if (aggregateType === BOUNDA_AGGREGATE) {
    return BOUNDA_TYPES.has(type) ? RUNTIME_SCHEMA_VERSION : null;
  }
  if (processOfStream(aggregateType) !== null) {
    if (!PROCESS_TYPES.has(type)) return null;
    if (!STATE_TYPES.has(type)) return RUNTIME_SCHEMA_VERSION;
    return (
      stateHistoryOf({ aggregates, aggregateType, type })?.schemaVersion ?? Number.POSITIVE_INFINITY
    );
  }
  if (type === SCHEDULED_COMMAND_FAILED_EVENT) return RUNTIME_SCHEMA_VERSION;
  const current = typeOfStored({ aggregates, aggregateType, type });
  return aggregates.byName[aggregateType]?.eventsByType[current]?.schemaVersion ?? null;
};

/**
 * The kinds of event the store's catalogue held when the app started.
 */
export interface StoredTypes {
  has(kind: Pick<StoredEventType, "aggregateType" | "type" | "schemaVersion">): boolean;
}

const keyOf = ({
  aggregateType,
  type,
  schemaVersion,
}: Pick<StoredEventType, "aggregateType" | "type" | "schemaVersion">): string =>
  JSON.stringify([aggregateType, type, schemaVersion]);

export interface StoredTypesOfFunction {
  (types: readonly StoredEventType[]): StoredTypes;
}

export const storedTypesOf: StoredTypesOfFunction = (types) => {
  const keys = new Set(types.map(keyOf));
  return { has: (kind) => keys.has(keyOf(kind)) };
};

interface StoredKind {
  readonly aggregateType: string;
  readonly type: string;
  readonly versions: number[];
  opened: boolean;
}

// Each aggregate type and type once, in code-point order, with the schema versions held of it in
// order and whether any of them opened a stream.
const kindsOf = (types: readonly StoredEventType[]): readonly StoredKind[] => {
  const kinds = new Map<string, StoredKind>();
  for (const { aggregateType, type, schemaVersion, opened } of types) {
    const key = JSON.stringify([aggregateType, type]);
    const kind = kinds.get(key) ?? { aggregateType, type, versions: [], opened: false };
    kind.versions.push(schemaVersion);
    kind.opened ||= opened;
    kinds.set(key, kind);
  }
  return [...kinds.values()]
    .map((kind) => ({ ...kind, versions: [...kind.versions].sort((a, b) => a - b) }))
    .sort(
      (a, b) => codePointOrder(a.aggregateType, b.aggregateType) || codePointOrder(a.type, b.type),
    );
};

export interface CheckStoredTypesArgs {
  readonly types: readonly StoredEventType[];
  /**
   * With the marks the store recorded, which say which types exported `begin`.
   */
  readonly aggregates: AggregatesRuntime;
  /**
   * The lineages of the aggregates' events against those the store recorded.
   */
  readonly lineage: Pick<StoredLineage, "problems">;
}

export interface CheckStoredTypesFunction {
  (args: CheckStoredTypesArgs): StoredTypes;
}

export interface RetiredOpenerArgs {
  readonly aggregate: AggregateRuntime;
  readonly storedMarks: Pick<StoredMarks, "begins">;
  readonly aggregateType: string;
  readonly type: string;
}

export interface RetiredOpenerFunction {
  (args: RetiredOpenerArgs): string | null;
}

/**
 * Why an event of a retired type cannot open a stream, `null` when it can: the type's module
 * exported `begin` in code that recorded its marks, or the aggregate's state is set up by `begin`
 * now, so a fold, which skips a retired event, would leave the stream without what it began with,
 * or unopened.
 */
export const retiredOpenerProblem: RetiredOpenerFunction = ({
  aggregate,
  storedMarks,
  aggregateType,
  type,
}) =>
  aggregate.opensWithBegin || storedMarks.begins(aggregateType, type)
    ? `${aggregateType}.${type} is retired, but it opened streams of "${aggregateType}", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it`
    : null;

// The file an event type's modules are named after: `OrderPlaced` is `order-placed`.
const fileOf = (type: string): string => toKebabCase(type.charAt(0).toLowerCase() + type.slice(1));

const problemOf = (
  aggregates: AggregatesRuntime,
  { aggregateType, type, versions, opened }: StoredKind,
): string | null => {
  const aggregate = aggregates.byName[aggregateType];
  const qualified = `${aggregateType}.${type}`;
  // A retired type, or one a retired type was formerly or merged in, is read as stored in whatever
  // version wrote it, but a fold skips it.
  if (aggregate?.lineage.get(type)?.retired === true) {
    return opened
      ? retiredOpenerProblem({
          aggregate,
          storedMarks: aggregates.storedMarks,
          aggregateType,
          type,
        })
      : null;
  }
  const known = knownVersionOf({ aggregates, aggregateType, type });
  const runtime = aggregateType === BOUNDA_AGGREGATE || processOfStream(aggregateType) !== null;
  if (known === null) {
    if (runtime) {
      return `${qualified} is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it`;
    }
    return aggregate === undefined
      ? null
      : `${qualified}: no module of the aggregate "${aggregateType}" names it. Retire it: add ${fileOf(type)}.ts to the aggregate, exporting only \`export const retired = true\`; or, if it was renamed, add "${type}" to \`formerly\` in the <event>.upcast.ts of the event it became, or to \`merged\` in that of the event it was merged into`;
  }
  const ahead = versions.filter((version) => version > known);
  if (ahead.length === 0) return null;
  const lineage = aggregate?.lineage.get(type);
  // A former or merged name's versions are the event's: its upcasters were left behind, not code
  // ahead. Those of a merged type, carried as they were, would read the event's own too.
  if (lineage !== undefined && lineage.type !== type) {
    const current = lineage.type;
    return `${qualified} was written in schema version ${ahead.join(", ")}, past the ${known} ${current}, the event it is now, reads: the schema version counts on across a rename or a merge, so the upcasters of ${current} must reach it. ${
      lineage.merged
        ? `It was merged in, so they read ${current}'s own events too: make those in ${fileOf(current)}.upcast.ts tell the payloads apart by the context's type`
        : `Carry those ${type} had into ${fileOf(current)}.upcast.ts`
    }`;
  }
  const carries =
    stateHistoryOf({ aggregates, aggregateType, type }) === null
      ? "was written"
      : `carries the state of the process ${processOfStream(aggregateType)}`;
  return `${qualified} ${carries} in schema version ${ahead.join(", ")}, past the ${known} this code reads: newer code wrote it. Deploy that code; roll forward, never back`;
};

/**
 * Checks every kind of event the store's catalogue holds against this code, so one that newer
 * code wrote refuses the start, with a `ConfigurationError` naming each, rather than the first
 * command or subscriber that reads it: a schema version past the one this code reads, and a type
 * of the runtime's own aggregate, or of a process's lifecycle, this core does not know. A type of
 * an aggregate of the app that no module names, neither an event nor a retired one, refuses it
 * too, since everything that reads would skip its events, and so does a retired type that opened
 * a stream, as `retiredOpenerProblem` tells; one of an aggregate this code does not know is left
 * alone. Refuses too, first, what `lineage` says the store's record of each event's lineage
 * refuses. Resolves to the kinds it checked, which tell an event read later that no start met from
 * one this one did.
 */
export const checkStoredTypes: CheckStoredTypesFunction = ({ types, aggregates, lineage }) => {
  const problems = [
    ...lineage.problems,
    ...kindsOf(types)
      .map((kind) => problemOf(aggregates, kind))
      .filter((problem) => problem !== null),
  ];
  if (problems.length > 0) {
    throw new ConfigurationError(
      `The store holds events this code does not account for:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
  return storedTypesOf(types);
};

export interface CheckRetiredMarksArgs {
  readonly types: readonly StoredEventType[];
  /**
   * With the marks the store recorded.
   */
  readonly aggregates: AggregatesRuntime;
  readonly lineageNames: readonly LineageName[];
}

export interface CheckRetiredMarksFunction {
  (args: CheckRetiredMarksArgs): void;
}

const wayBack = (
  type: string,
  recordedRetired: boolean,
): { readonly deploy: string; readonly retire: string } =>
  recordedRetired
    ? {
        deploy: `take it back for one deploy under another name, with "${type}" in its formerly,`,
        retire: `retire it under that name: a start recorded "${type}" retired, so no event takes its name again`,
      }
    : { deploy: "deploy once with its module", retire: "retire it" };

/**
 * Refuses, with a `ConfigurationError` naming each, a retired type the store holds events of, under
 * any name it had, but no marks for, under any of them: no start recorded what it marked, so its
 * values written in the clear could never be sealed. A start records the marks of every type it
 * has a module for, unless the tenant is frozen, until it thaws. Refuses too a retired type whose
 * recorded marks give a field different categories that no walk settled and that a set may have
 * left in the clear, as `unsettledFields` names them: which one such a value is sealed under would
 * depend on the order instances started in, and one whose recorded marks name a category
 * `bounda.personal-data.ts` neither declares nor retires, which no retention or exemption would
 * keep what is sealed under it by.
 */
export const checkRetiredMarks: CheckRetiredMarksFunction = ({
  types,
  aggregates,
  lineageNames,
}) => {
  // Each retired type once, under the name it was retired as, whichever of its names the store
  // holds events under: the sets of every one of them are its.
  const retired = new Map<string, { readonly aggregateType: string; readonly type: string }>();
  for (const { aggregateType, type } of kindsOf(types)) {
    const lineage = aggregates.byName[aggregateType]?.lineage.get(type);
    if (lineage?.retired !== true) continue;
    retired.set(JSON.stringify([aggregateType, lineage.type]), {
      aggregateType,
      type: lineage.type,
    });
  }
  const recordedRetired = new Set(
    lineageNames
      .filter(({ kind, role }) => kind === EVENT_LINEAGE && role === "retired")
      .map(({ scope, name }) => JSON.stringify([scope, name])),
  );
  const problems = [...retired.values()]
    .sort(
      (a, b) => codePointOrder(a.aggregateType, b.aggregateType) || codePointOrder(a.type, b.type),
    )
    .flatMap(({ aggregateType, type }) => {
      const qualified = `${aggregateType}.${type}`;
      const { deploy, retire } = wayBack(
        type,
        recordedRetired.has(JSON.stringify([aggregateType, type])),
      );
      const sets = aggregates.storedMarks.of(aggregateType, type);
      if (sets.length === 0) {
        return [
          `${qualified} is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or ${deploy} on a tenant that is not frozen, then ${retire}`,
        ];
      }
      const unknown = [
        ...new Set(
          sets.flatMap((set) =>
            set === null ? [] : set.fields.map((field) => fieldCategory(set, field)),
          ),
        ),
      ]
        .filter((category) => !aggregates.categories.has(category))
        .sort(codePointOrder)
        .map(
          (category) =>
            `${qualified} is retired, and its recorded marks seal values in the category "${category}", which bounda.personal-data.ts neither declares nor retires: declare it again, its whole declaration with retired: true`,
        );
      return [
        ...unknown,
        ...unsettledFields({
          sets,
          authority: aggregates.storedMarks.authority(aggregateType, type),
        }).map(
          ({ field, categories }) =>
            `${qualified} is retired, but its recorded marks give "${field}" different categories (${categories.join(", ")}), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: ${deploy} declaring ${field}, optional and marked in the category to keep, let the backfill catch up, then ${retire}`,
        ),
      ];
    });
  if (problems.length > 0) {
    throw new ConfigurationError(
      `The store holds events of retired types this code cannot seal:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
};
