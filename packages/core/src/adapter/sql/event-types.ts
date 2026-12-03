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

/**
 * The statement that creates the catalogue of event types `EventStore.types` reads: one row per
 * aggregate type, event type and schema version.
 */
export const eventTypesTableStatement: EventTypesTableStatementFunction = ({ dialect, table }) =>
  `CREATE TABLE IF NOT EXISTS ${table} (
    "aggregate_type" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "schema_version" INTEGER NOT NULL,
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

export interface RecordEventTypesArgs {
  readonly dialect: Pick<SqlDialect, "placeholder">;
  /**
   * Already quoted.
   */
  readonly table: string;
  readonly events: readonly PendingEvent[];
}

export interface RecordEventTypesFunction {
  (args: RecordEventTypesArgs): readonly InsertStatement[];
}

const PARAMETERS_PER_TYPE = 3;

const TYPES_PER_INSERT = Math.floor(MAX_PARAMETERS_PER_STATEMENT / PARAMETERS_PER_TYPE);

const kindsOf = (events: readonly PendingEvent[]): readonly StoredEventType[] => {
  const kinds = new Map<string, StoredEventType>();
  for (const { aggregateType, type, metadata } of events) {
    const kind = { aggregateType, type, schemaVersion: metadata.schemaVersion };
    kinds.set(JSON.stringify([aggregateType, type, metadata.schemaVersion]), kind);
  }
  // In one order every writer shares, so two that record the same new kinds wait on each other
  // instead of deadlocking.
  return [...kinds.values()].sort(
    (a, b) =>
      codePointOrder(a.aggregateType, b.aggregateType) ||
      codePointOrder(a.type, b.type) ||
      a.schemaVersion - b.schemaVersion,
  );
};

/**
 * The statements an append runs in its transaction to record the kinds of `events` in the
 * catalogue, each once, leaving a kind already there as it is, so two writers recording the same
 * one never conflict.
 */
export const recordEventTypesStatements: RecordEventTypesFunction = ({
  dialect,
  table,
  events,
}) => {
  const kinds = kindsOf(events);
  const statements: InsertStatement[] = [];
  for (let start = 0; start < kinds.length; start += TYPES_PER_INSERT) {
    const slice = kinds.slice(start, start + TYPES_PER_INSERT);
    const rows = slice.map((_, row) => {
      const first = row * PARAMETERS_PER_TYPE + 1;
      return `(${Array.from({ length: PARAMETERS_PER_TYPE }, (_, index) => dialect.placeholder(first + index)).join(", ")})`;
    });
    statements.push({
      sql: `INSERT INTO ${table} ("aggregate_type", "type", "schema_version") VALUES ${rows.join(", ")} ON CONFLICT DO NOTHING`,
      params: slice.flatMap(({ aggregateType, type, schemaVersion }) => [
        aggregateType,
        type,
        schemaVersion,
      ]),
    });
  }
  return statements;
};

export interface RecordResealedTypeArgs {
  readonly dialect: Pick<SqlDialect, "placeholder">;
  /**
   * Both already quoted.
   */
  readonly table: string;
  readonly events: string;
  readonly position: number;
  readonly schemaVersion: number;
}

export interface RecordResealedTypeFunction {
  (args: RecordResealedTypeArgs): InsertStatement;
}

/**
 * The statement a reseal runs in its transaction to record the kind it gives the event at
 * `position` by writing it in `schemaVersion`.
 */
export const recordResealedTypeStatement: RecordResealedTypeFunction = ({
  dialect,
  table,
  events,
  position,
  schemaVersion,
}) => ({
  sql: `INSERT INTO ${table} ("aggregate_type", "type", "schema_version") SELECT "aggregate_type", "type", CAST(${dialect.placeholder(1)} AS INTEGER) FROM ${events} WHERE "position" = ${dialect.placeholder(2)} ON CONFLICT DO NOTHING`,
  params: [schemaVersion, position],
});

export interface SelectEventTypesFunction {
  (table: string): string;
}

/**
 * The statement that reads the whole catalogue, each row one `eventTypeOfRow` decodes.
 */
export const selectEventTypesStatement: SelectEventTypesFunction = (table) =>
  `SELECT "aggregate_type", "type", "schema_version" FROM ${table}`;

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
});
