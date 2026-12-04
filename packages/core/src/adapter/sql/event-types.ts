import type { PendingEvent, StoredEventType } from "../storage/event-store.ts";
import type { SqlDialect } from "./dialect.ts";
import { type InsertStatement, MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";
import { codePointOrder } from "./order.ts";

export interface EventTypesTableStatementArgs {
  readonly dialect: Pick<SqlDialect, "name">;
  /**
   * Already quoted.
   */
  readonly table: string;
}

export interface EventTypesTableStatementFunction {
  (args: EventTypesTableStatementArgs): string;
}

export interface OpenedColumnFunction {
  (dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The definition of the catalogue's `"opened"` column, as `CREATE TABLE` and `ADD COLUMN` take it.
 */
export const openedColumn: OpenedColumnFunction = (dialect) =>
  `"opened" ${dialect.name === "sqlite" ? "INTEGER NOT NULL DEFAULT 0" : "boolean NOT NULL DEFAULT false"}`;

/**
 * The statement that creates the catalogue of event types `EventStore.types` reads: one row per
 * aggregate type, event type and schema version, with whether an event of it opened a stream.
 */
export const eventTypesTableStatement: EventTypesTableStatementFunction = ({ dialect, table }) =>
  `CREATE TABLE IF NOT EXISTS ${table} (
    "aggregate_type" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "schema_version" INTEGER NOT NULL,
    ${openedColumn(dialect)},
    PRIMARY KEY ("aggregate_type", "type", "schema_version")
  )${dialect.name === "sqlite" ? " WITHOUT ROWID" : ""}`;

export interface FillEventTypesStatementArgs {
  /**
   * Both already quoted.
   */
  readonly table: string;
  readonly events: string;
  /**
   * The engine's expression for the schema version in an event row's `"metadata"`.
   */
  readonly schemaVersion: string;
}

export interface FillEventTypesStatementFunction {
  (args: FillEventTypesStatementArgs): string;
}

/**
 * The statement that records in the catalogue every kind of event the events table holds, for the
 * migration that creates the catalogue over events written before it.
 */
export const fillEventTypesStatement: FillEventTypesStatementFunction = ({
  table,
  events,
  schemaVersion,
}) =>
  `INSERT INTO ${table} ("aggregate_type", "type", "schema_version") SELECT DISTINCT "aggregate_type", "type", ${schemaVersion} FROM ${events} WHERE TRUE ON CONFLICT DO NOTHING`;

export interface KindsOfEventsFunction {
  (
    events: readonly Pick<PendingEvent, "aggregateType" | "type" | "metadata" | "version">[],
    /**
     * Whether the stream already holds an event the runtime did not write, before `events`.
     */
    held: boolean,
  ): readonly StoredEventType[];
}

/**
 * The kind of each event of one stream, in the order of their versions, as the catalogue keeps
 * it: opened when the event is at version 1 of its stream, or is the first the runtime did not
 * write, after only events of its own, such as a `ScheduledCommandFailed` for a stream no command
 * had written yet.
 */
export const kindsOfEvents: KindsOfEventsFunction = (events, held) => {
  let before = held;
  return events.map(({ aggregateType, type, metadata, version }) => {
    const opened = version === 1 || (!before && !metadata.system);
    before ||= !metadata.system;
    return { aggregateType, type, schemaVersion: metadata.schemaVersion, opened };
  });
};

// An event row the runtime did not write: one whose metadata says nothing of `system` included.
const appEventCondition = (dialect: Pick<SqlDialect, "name">, alias: string): string =>
  dialect.name === "sqlite"
    ? `COALESCE(json_extract(${alias}."metadata", '$.system'), 0) = 0`
    : `(${alias}."metadata"->>'system')::boolean IS NOT TRUE`;

// The rule `kindsOfEvents` follows, for the event row `alias` names; `events` and `alias` quoted.
const openingCondition = (
  dialect: Pick<SqlDialect, "name">,
  events: string,
  alias: string,
): string =>
  `(${alias}."version" = 1 OR (${appEventCondition(dialect, alias)} AND NOT EXISTS (SELECT 1 FROM ${events} AS "earlier" WHERE "earlier"."aggregate_type" = ${alias}."aggregate_type" AND "earlier"."aggregate_id" = ${alias}."aggregate_id" AND "earlier"."version" < ${alias}."version" AND ${appEventCondition(dialect, '"earlier"')})))`;

export interface OpenedEventStatementArgs {
  readonly dialect: Pick<SqlDialect, "name" | "placeholder">;
  /**
   * The events table, already quoted.
   */
  readonly events: string;
}

export interface StreamHeadStatementArgs extends OpenedEventStatementArgs {
  /**
   * Whether to read `"held"`, which only an append holding an event the runtime did not write
   * needs: `kindsOfEvents` marks the runtime's own opened at version 1 alone. Without it, `"held"`
   * is false and the stream is not searched.
   */
  readonly held: boolean;
}

export interface StreamHeadStatementFunction {
  (args: StreamHeadStatementArgs): string;
}

export interface OpenedEventStatementFunction {
  (args: OpenedEventStatementArgs): string;
}

/**
 * The statement that reads a stream's version, `"version"`, 0 for none, and whether it holds an
 * event the runtime did not write, `"held"`, as an append takes them for `kindsOfEvents`: its
 * parameters are the aggregate type and id, then, with `held`, both again.
 */
export const streamHeadStatement: StreamHeadStatementFunction = ({ dialect, events, held }) => {
  const reads = held
    ? `EXISTS (SELECT 1 FROM ${events} AS "held" WHERE "held"."aggregate_type" = ${dialect.placeholder(3)} AND "held"."aggregate_id" = ${dialect.placeholder(4)} AND ${appEventCondition(dialect, '"held"')})`
    : "FALSE";
  return `SELECT COALESCE(MAX("version"), 0) AS "version", ${reads} AS "held" FROM ${events} WHERE "aggregate_type" = ${dialect.placeholder(1)} AND "aggregate_id" = ${dialect.placeholder(2)}`;
};

/**
 * The statement that reads whether the event at a global position opened its stream, `"opened"`,
 * by the rule `kindsOfEvents` follows: what a reseal that rewrites its schema version records.
 * Its one parameter is the position.
 */
export const openedEventStatement: OpenedEventStatementFunction = ({ dialect, events }) =>
  `SELECT ${openingCondition(dialect, events, '"event"')} AS "opened" FROM ${events} AS "event" WHERE "event"."position" = ${dialect.placeholder(1)}`;

// Each kind once, in one order every writer shares, so two that record the same new kinds wait on
// each other instead of deadlocking.
const ordered = (kinds: readonly StoredEventType[]): readonly StoredEventType[] => {
  const unique = new Map<string, StoredEventType>();
  for (const kind of kinds) {
    const key = JSON.stringify([kind.aggregateType, kind.type, kind.schemaVersion]);
    unique.set(key, { ...kind, opened: kind.opened || unique.get(key)?.opened === true });
  }
  return [...unique.values()].sort(
    (a, b) =>
      codePointOrder(a.aggregateType, b.aggregateType) ||
      codePointOrder(a.type, b.type) ||
      a.schemaVersion - b.schemaVersion,
  );
};

/**
 * The kinds a transaction's appends and reseals record in the catalogue, held until the
 * transaction records them all at once just before it commits: two transactions that first write
 * the same kinds, in whatever order, then wait on each other instead of deadlocking.
 */
export interface PendingEventTypes {
  add(kinds: readonly StoredEventType[]): void;
  /**
   * Every kind held, each once, in the order `recordEventTypesStatements` records them.
   */
  held(): readonly StoredEventType[];
}

export interface PendingEventTypesFunction {
  (): PendingEventTypes;
}

export const pendingEventTypes: PendingEventTypesFunction = () => {
  const kinds: StoredEventType[] = [];
  return {
    add: (added) => {
      kinds.push(...added);
    },
    held: () => ordered(kinds),
  };
};

export interface FillOpenedEventTypesArgs extends FillEventTypesStatementArgs {
  readonly dialect: Pick<SqlDialect, "name">;
}

export interface FillOpenedEventTypesFunction {
  (args: FillOpenedEventTypesArgs): string;
}

/**
 * The statement that marks opened every kind of the catalogue an event that opened its stream, by
 * the rule `kindsOfEvents` follows, is stored in, for the migration that adds `"opened"` over
 * events written before it.
 */
export const fillOpenedEventTypesStatement: FillOpenedEventTypesFunction = ({
  dialect,
  table,
  events,
  schemaVersion,
}) =>
  `UPDATE ${table} SET "opened" = TRUE WHERE NOT "opened" AND ("aggregate_type", "type", "schema_version") IN (SELECT "event"."aggregate_type", "event"."type", ${schemaVersion} FROM ${events} AS "event" WHERE ${openingCondition(dialect, events, '"event"')})`;

export interface RecordEventTypesArgs {
  readonly dialect: Pick<SqlDialect, "placeholder">;
  /**
   * Already quoted.
   */
  readonly table: string;
  readonly kinds: readonly StoredEventType[];
}

export interface RecordEventTypesFunction {
  (args: RecordEventTypesArgs): readonly InsertStatement[];
}

const PARAMETERS_PER_TYPE = 3;

const TYPES_PER_INSERT = Math.floor(MAX_PARAMETERS_PER_STATEMENT / PARAMETERS_PER_TYPE);

/**
 * The statements that record `kinds` in the catalogue, each once, in the order every writer
 * shares, leaving a kind already there as it is, so two writers recording the same one never
 * conflict, and then mark opened a kind already there that an event opens a stream in for the
 * first time, an update that finds it opened writing nothing: what an append or a
 * reseal runs in its transaction, or a transaction just before it commits.
 */
export const recordEventTypesStatements: RecordEventTypesFunction = ({
  dialect,
  table,
  kinds: given,
}) => {
  const kinds = ordered(given);
  const statements: InsertStatement[] = [];
  for (let start = 0; start < kinds.length; start += TYPES_PER_INSERT) {
    const slice = kinds.slice(start, start + TYPES_PER_INSERT);
    const rows = slice.map(({ opened }, row) => {
      const first = row * PARAMETERS_PER_TYPE + 1;
      const keys = Array.from({ length: PARAMETERS_PER_TYPE }, (_, index) =>
        dialect.placeholder(first + index),
      );
      return `(${keys.join(", ")}, ${opened ? "TRUE" : "FALSE"})`;
    });
    statements.push({
      sql: `INSERT INTO ${table} ("aggregate_type", "type", "schema_version", "opened") VALUES ${rows.join(", ")} ON CONFLICT DO NOTHING`,
      params: slice.flatMap(({ aggregateType, type, schemaVersion }) => [
        aggregateType,
        type,
        schemaVersion,
      ]),
    });
  }
  for (const { aggregateType, type, schemaVersion } of kinds.filter(({ opened }) => opened)) {
    statements.push({
      sql: `UPDATE ${table} SET "opened" = TRUE WHERE "aggregate_type" = ${dialect.placeholder(1)} AND "type" = ${dialect.placeholder(2)} AND "schema_version" = ${dialect.placeholder(3)} AND NOT "opened"`,
      params: [aggregateType, type, schemaVersion],
    });
  }
  return statements;
};

export interface SelectEventTypesFunction {
  (table: string): string;
}

/**
 * The statement that reads the whole catalogue, each row one `eventTypeOfRow` decodes.
 */
export const selectEventTypesStatement: SelectEventTypesFunction = (table) =>
  `SELECT "aggregate_type", "type", "schema_version", "opened" FROM ${table}`;

export interface EventTypeOfRowFunction {
  (row: Readonly<Record<string, unknown>>): StoredEventType;
}

/**
 * A kind of event as `selectEventTypesStatement` reads it.
 */
export const eventTypeOfRow: EventTypeOfRowFunction = (row) => ({
  aggregateType: String(row.aggregate_type),
  type: String(row.type),
  schemaVersion: Number(row.schema_version),
  opened: Number(row.opened) !== 0,
});
