import { codePointOrder } from "../../adapter/sql/order.ts";
import type { StoredEventType } from "../../adapter/storage/event-store.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import { PROCESS_EVENTS, processOfStream } from "../process/lifecycle.ts";
import {
  RUNTIME_EVENT_TYPES,
  RUNTIME_SCHEMA_VERSION,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../system-events.ts";
import type { AggregatesRuntime } from "./runtime.ts";

const BOUNDA_TYPES: ReadonlySet<string> = new Set(
  RUNTIME_EVENT_TYPES.filter((type) => type !== SCHEDULED_COMMAND_FAILED_EVENT),
);

const PROCESS_TYPES: ReadonlySet<string> = new Set(Object.values(PROCESS_EVENTS));

export interface KnownVersionArgs {
  readonly aggregates: AggregatesRuntime;
  readonly aggregateType: string;
  readonly type: string;
  /**
   * The event's `metadata.system`; absent for a kind of the catalogue, which does not tell.
   */
  readonly system?: boolean;
}

export interface KnownVersionFunction {
  (args: KnownVersionArgs): number | null;
}

/**
 * The newest schema version this code reads a kind of event in, `null` for a kind it has no
 * module for: the runtime's own events, and a process's lifecycle events, are read in the one
 * version the runtime writes them in.
 */
export const knownVersionOf: KnownVersionFunction = ({
  aggregates,
  aggregateType,
  type,
  system,
}) => {
  if (aggregateType === BOUNDA_AGGREGATE) {
    return BOUNDA_TYPES.has(type) ? RUNTIME_SCHEMA_VERSION : null;
  }
  if (processOfStream(aggregateType) !== null) {
    return PROCESS_TYPES.has(type) ? RUNTIME_SCHEMA_VERSION : null;
  }
  const failed = type === SCHEDULED_COMMAND_FAILED_EVENT ? RUNTIME_SCHEMA_VERSION : null;
  if (system === true) return failed;
  const own = aggregates.byName[aggregateType]?.eventsByType[type]?.schemaVersion ?? null;
  return system === false ? own : (own ?? failed);
};

/**
 * The kinds of event the store's catalogue held when the app started.
 */
export interface StoredTypes {
  has(kind: StoredEventType): boolean;
}

const keyOf = ({ aggregateType, type, schemaVersion }: StoredEventType): string =>
  JSON.stringify([aggregateType, type, schemaVersion]);

export interface StoredTypesOfFunction {
  (types: readonly StoredEventType[]): StoredTypes;
}

export const storedTypesOf: StoredTypesOfFunction = (types) => {
  const keys = new Set(types.map(keyOf));
  return { has: (kind) => keys.has(keyOf(kind)) };
};

export interface CheckStoredTypesArgs {
  readonly types: readonly StoredEventType[];
  readonly aggregates: AggregatesRuntime;
}

export interface CheckStoredTypesFunction {
  (args: CheckStoredTypesArgs): StoredTypes;
}

const problemOf = (
  aggregates: AggregatesRuntime,
  aggregateType: string,
  type: string,
  versions: readonly number[],
): string | null => {
  const known = knownVersionOf({ aggregates, aggregateType, type });
  const qualified = `${aggregateType}.${type}`;
  const runtime = aggregateType === BOUNDA_AGGREGATE || processOfStream(aggregateType) !== null;
  if (known === null) {
    return runtime
      ? `${qualified} is no event of this Bounda's runtime: a newer Bounda wrote it. Upgrade @bounda-dev/core to it`
      : null;
  }
  const ahead = versions.filter((version) => version > known);
  if (ahead.length === 0) return null;
  return `${qualified} was written in schema version ${ahead.join(", ")}, past the ${known} this code reads: newer code wrote it. Deploy that code; roll forward, never back`;
};

/**
 * Checks every kind of event the store's catalogue holds against this code, so one that newer
 * code wrote refuses the start, with a `ConfigurationError` naming each, rather than the first
 * command or subscriber that reads it: a schema version past the one this code reads, and a type
 * of the runtime's own aggregate, or of a process's lifecycle, this core does not know. A kind
 * whose module this code lacks is left alone. Resolves to the kinds it checked, which tell an
 * event read later that no start met from one this one did.
 */
export const checkStoredTypes: CheckStoredTypesFunction = ({ types, aggregates }) => {
  const versions = new Map<string, { aggregateType: string; type: string; versions: number[] }>();
  for (const { aggregateType, type, schemaVersion } of types) {
    const key = JSON.stringify([aggregateType, type]);
    const kind = versions.get(key) ?? { aggregateType, type, versions: [] };
    kind.versions.push(schemaVersion);
    versions.set(key, kind);
  }
  const problems = [...versions.values()]
    .sort(
      (a, b) => codePointOrder(a.aggregateType, b.aggregateType) || codePointOrder(a.type, b.type),
    )
    .map(({ aggregateType, type, versions: held }) =>
      problemOf(
        aggregates,
        aggregateType,
        type,
        [...held].sort((a, b) => a - b),
      ),
    )
    .filter((problem) => problem !== null);
  if (problems.length > 0) {
    throw new ConfigurationError(
      `The store holds events this code cannot read:\n${problems.map((problem) => `- ${problem}`).join("\n")}`,
    );
  }
  return storedTypesOf(types);
};
