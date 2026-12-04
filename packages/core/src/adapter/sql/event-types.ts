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

export interface KindsOfEventsFunction {
  (
    events: readonly Pick<PendingEvent, "aggregateType" | "type" | "metadata">[],
  ): readonly StoredEventType[];
}

/**
 * The kind of each event, as the catalogue keeps it.
 */
export const kindsOfEvents: KindsOfEventsFunction = (events) =>
  events.map(({ aggregateType, type, metadata }) => ({
    aggregateType,
    type,
    schemaVersion: metadata.schemaVersion,
  }));

// Each kind once, in one order every writer shares, so two that record the same new kinds wait on
// each other instead of deadlocking.
const ordered = (kinds: readonly StoredEventType[]): readonly StoredEventType[] => {
  const unique = new Map<string, StoredEventType>();
  for (const kind of kinds) {
    unique.set(JSON.stringify([kind.aggregateType, kind.type, kind.schemaVersion]), kind);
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
 * conflict: what an append or a reseal runs in its transaction, or a transaction just before it
 * commits.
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
