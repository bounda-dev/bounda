import { ConcurrencyError, type EventMetadata, type StoredEvent } from "@bounda-dev/core";
import {
  checkAppendedEvents,
  type EventStore,
  type StoredEventType,
} from "@bounda-dev/core/adapter";
import {
  checkSqlAppend,
  eventTypeOfRow,
  holdsResealedFrom,
  insertEventsStatements,
  kindsOfEvents,
  lineageNameOfRow,
  marksOfRow,
  openedEventStatement,
  type PendingEventTypes,
  pendingEventTypes,
  positionsByVersion,
  postgresqlDialect,
  recordEventTypesStatements,
  recordLineageStatements,
  recordMarksStatements,
  recordSealedStatements,
  runInOrder,
  type SqlTransaction,
  selectEventTypesStatement,
  selectLineageNamesStatement,
  selectMarksStatement,
  streamHeadStatement,
} from "@bounda-dev/core/adapter/sql";
import type { PostgresqlDatabase } from "./database.ts";

export interface CreatePostgresqlEventStoreArgs {
  readonly db: PostgresqlDatabase;
  readonly table: string;
  /**
   * The catalogue of event types, which every append and reseal records in.
   */
  readonly eventTypes: string;
  /**
   * The kinds of an open transaction, which records them before it commits; absent, each append
   * and reseal records its own.
   */
  readonly pending?: PendingEventTypes;
  /**
   * The marks event types had, which `recordMarks` writes and `marksOf` reads.
   */
  readonly eventMarks: string;
  /**
   * The names of lineages, which `recordLineage` writes and `lineageNames` reads.
   */
  readonly lineageNames: string;
  /**
   * Text hashed into the advisory lock every append takes for the duration of its transaction.
   */
  readonly lockKey: string;
  /**
   * The `NOTIFY` channel every append publishes the last position on, inside its transaction, so
   * listeners hear about the events only once they are committed.
   */
  readonly channel: string;
  /**
   * The key and person tables an append checks the persons it names against.
   */
  readonly personalKeys: string;
  readonly restrictions: string;
  readonly persons: string;
}

export interface CreatePostgresqlEventStoreFunction {
  (args: CreatePostgresqlEventStoreArgs): EventStore;
}

const COLUMNS =
  '"position", "id", "aggregate_type", "aggregate_id", "version", "type", "payload", "timestamp", "metadata", "person"';

const toStoredEvent = (row: Record<string, unknown>): StoredEvent => ({
  position: Number(row.position),
  id: String(row.id),
  aggregateType: String(row.aggregate_type),
  aggregateId: String(row.aggregate_id),
  version: Number(row.version),
  type: String(row.type),
  payload: row.payload,
  timestamp: String(row.timestamp),
  metadata: row.metadata as EventMetadata,
  person: row.person === null ? null : String(row.person),
});

const IDS_PER_STATEMENT = 90;

const chunksOf = (ids: readonly string[]): string[][] => {
  const chunks: string[][] = [];
  for (let left = [...new Set(ids)]; left.length > 0; left = left.slice(IDS_PER_STATEMENT)) {
    chunks.push(left.slice(0, IDS_PER_STATEMENT));
  }
  return chunks;
};

// One numbered parameter per id of `chunk`, from `from` on.
const placeholders = (chunk: readonly string[], from: number): string =>
  chunk.map((_, index) => `$${from + index}`).join(", ");

/**
 * Every append takes the advisory lock first, so appends are serialised: the `BIGSERIAL` position
 * matches commit order, and `readAll` never sees a gap that a transaction still uncommitted would
 * later fill. The lock bounds throughput, which is plenty for the workloads Bounda targets.
 */
export const createPostgresqlEventStore: CreatePostgresqlEventStoreFunction = ({
  db,
  table,
  eventTypes,
  pending,
  eventMarks,
  lineageNames: lineage,
  lockKey,
  channel,
  personalKeys,
  restrictions,
  persons,
}) => {
  const record = async (tx: SqlTransaction, kinds: readonly StoredEventType[]): Promise<void> => {
    if (pending === undefined) {
      await runInOrder(
        tx,
        recordEventTypesStatements({ dialect: postgresqlDialect, table: eventTypes, kinds }),
      );
    } else pending.add(kinds);
  };
  const currentVersion = async (
    executor: Pick<PostgresqlDatabase, "all">,
    aggregateType: string,
    aggregateId: string,
  ): Promise<number> => {
    const [row] = await executor.all(
      `SELECT COALESCE(MAX("version"), 0) AS "version" FROM ${table} WHERE "aggregate_type" = $1 AND "aggregate_id" = $2`,
      [aggregateType, aggregateId],
    );
    return Number(row?.version ?? 0);
  };

  return {
    append: (args) =>
      db.write(async (tx) => {
        checkAppendedEvents(args);
        const { aggregateType, aggregateId, expectedVersion, events } = args;
        // Whether the stream already holds an event the runtime did not write matters only to an
        // append of one.
        const owned = events.some(({ metadata }) => !metadata.system);
        await tx.run("SELECT pg_advisory_xact_lock(hashtext($1))", [lockKey]);
        const [head] = await tx.all(
          streamHeadStatement({ dialect: postgresqlDialect, events: table, held: owned }),
          owned
            ? [aggregateType, aggregateId, aggregateType, aggregateId]
            : [aggregateType, aggregateId],
        );
        const actualVersion = Number(head?.version ?? 0);
        if (actualVersion !== expectedVersion) {
          throw new ConcurrencyError({
            streamId: `${aggregateType}:${aggregateId}`,
            expectedVersion,
            actualVersion,
          });
        }
        // `forget` and `restrict` take the append lock first, so they commit before the check or
        // after the write; the share lock also holds off a writer of those rows that does not.
        await checkSqlAppend({
          tx,
          dialect: postgresqlDialect,
          tables: { personalKeys, restrictions, persons },
          args,
          lock: "FOR SHARE",
        });
        const rows: Record<string, unknown>[] = [];
        for (const { sql, params } of insertEventsStatements({
          dialect: postgresqlDialect,
          table,
          events,
          encodeJson: (value) => postgresqlDialect.encode("json", value),
        })) {
          rows.push(...(await tx.all(sql, params)));
        }
        await record(tx, kindsOfEvents(events, head?.held === true));
        const positions = positionsByVersion(rows);
        const stored = events.map((event) => ({
          ...event,
          position: positions.get(event.version) as number,
        }));
        const last = stored.at(-1);
        if (last !== undefined) {
          await tx.run("SELECT pg_notify($1, $2)", [channel, String(last.position)]);
        }
        return { version: actualVersion + stored.length, events: stored };
      }),
    // A load of the whole stream reads one statement, whose last row is the head. A window is read
    // after the head and bounded by it: outside a transaction, an append landing between the two
    // reads would otherwise report a head past the events returned.
    load: async ({ aggregateType, aggregateId, fromVersion = 1, toVersion }) => {
      if (fromVersion <= 1 && toVersion === undefined) {
        const rows = await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE "aggregate_type" = $1 AND "aggregate_id" = $2 ORDER BY "version"`,
          [aggregateType, aggregateId],
        );
        const events = rows.map(toStoredEvent);
        return { events, version: events.at(-1)?.version ?? 0 };
      }
      const version = await currentVersion(db, aggregateType, aggregateId);
      const last = Math.min(version, toVersion ?? version);
      const rows =
        last < fromVersion
          ? []
          : await db.all(
              `SELECT ${COLUMNS} FROM ${table} WHERE "aggregate_type" = $1 AND "aggregate_id" = $2 AND "version" >= $3 AND "version" <= $4 ORDER BY "version"`,
              [aggregateType, aggregateId, fromVersion, last],
            );
      return { events: rows.map(toStoredEvent), version };
    },
    readOne: async ({ aggregateType, aggregateId, eventId }) => {
      const [row] = await db.all(
        `SELECT ${COLUMNS} FROM ${table} WHERE "id" = $1 AND "aggregate_type" = $2 AND "aggregate_id" = $3`,
        [eventId, aggregateType, aggregateId],
      );
      return row === undefined ? null : toStoredEvent(row);
    },
    readAll: async ({ afterPosition, limit, skip }) =>
      (
        await (skip === undefined
          ? db.all(
              `SELECT ${COLUMNS} FROM ${table} WHERE "position" > $1 ORDER BY "position" LIMIT $2`,
              [afterPosition, limit],
            )
          : db.all(
              `SELECT ${COLUMNS} FROM ${table} WHERE "position" > $1 AND "position" <= $3 AND ("aggregate_type", "type") NOT IN (SELECT "kind"->>0, "kind"->>1 FROM jsonb_array_elements($4::text::jsonb) AS "kind") ORDER BY "position" LIMIT $2`,
              [
                afterPosition,
                limit,
                skip.through,
                JSON.stringify(skip.kinds.map(({ aggregateType, type }) => [aggregateType, type])),
              ],
            ))
      ).map(toStoredEvent),
    readByPerson: async ({ person, afterPosition, limit }) =>
      (
        await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE "person" = $1 AND "position" > $2 ORDER BY "position" LIMIT $3`,
          [person, afterPosition, limit],
        )
      ).map(toStoredEvent),
    firstPositions: async (persons) => {
      const first = new Map<string, number>();
      for (const chunk of chunksOf(persons)) {
        const rows = await db.all(
          `SELECT "person", MIN("position") AS "position" FROM ${table} WHERE "person" IN (${placeholders(chunk, 1)}) GROUP BY "person"`,
          chunk,
        );
        for (const row of rows) first.set(String(row.person), Number(row.position));
      }
      return first;
    },
    loadMany: async ({ aggregateType, aggregateIds }) => {
      const loaded = new Map<string, StoredEvent[]>();
      for (const chunk of chunksOf(aggregateIds)) {
        const rows = await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE "aggregate_type" = $1 AND "aggregate_id" IN (${placeholders(chunk, 2)}) ORDER BY "aggregate_id", "version"`,
          [aggregateType, ...chunk],
        );
        for (const row of rows) {
          const event = toStoredEvent(row);
          const stream = loaded.get(event.aggregateId);
          if (stream === undefined) loaded.set(event.aggregateId, [event]);
          else stream.push(event);
        }
      }
      return loaded;
    },
    lastPosition: async () => {
      const [row] = await db.all(
        `SELECT COALESCE(MAX("position"), 0) AS "position" FROM ${table}`,
        [],
      );
      return Number(row?.position ?? 0);
    },
    types: async () => {
      const kinds = pendingEventTypes();
      kinds.add((await db.all(selectEventTypesStatement(eventTypes), [])).map(eventTypeOfRow));
      if (pending !== undefined) kinds.add(pending.held());
      return kinds.held();
    },
    recordMarks: ({ marks, at }) =>
      db.write(async (tx) => {
        for (const { sql, params } of recordMarksStatements({
          dialect: postgresqlDialect,
          table: eventMarks,
          marks,
          at,
        })) {
          await tx.run(sql, params);
        }
      }),
    marksOf: async (of) => {
      const { sql, params } = selectMarksStatement({
        dialect: postgresqlDialect,
        table: eventMarks,
        of,
      });
      return (await db.all(sql, params)).map(marksOfRow);
    },
    recordSealed: ({ sets, through }) =>
      db.write(async (tx) => {
        for (const { sql, params } of recordSealedStatements({
          dialect: postgresqlDialect,
          table: eventMarks,
          sets,
          through,
        })) {
          await tx.run(sql, params);
        }
      }),
    lineageNames: async () =>
      (await db.all(selectLineageNamesStatement(lineage), [])).map(lineageNameOfRow),
    recordLineage: ({ names }) =>
      db.write(async (tx) => {
        for (const { sql, params } of recordLineageStatements({
          dialect: postgresqlDialect,
          table: lineage,
          names,
        })) {
          await tx.run(sql, params);
        }
      }),
    reseal: (events) =>
      db.write(async (tx) => {
        // Every event checked is locked, in position order, before any is written: no write comes
        // between a check and its write, and two reseals of the same events wait on each other.
        const held = new Map<number, StoredEvent>();
        const checked = events.flatMap(({ position, from }) =>
          from === undefined ? [] : [position],
        );
        for (const position of checked.sort((a, b) => a - b)) {
          const [row] = await tx.all(
            `SELECT ${COLUMNS} FROM ${table} WHERE "position" = $1 FOR UPDATE`,
            [position],
          );
          if (row !== undefined) held.set(position, toStoredEvent(row));
        }
        const kinds: StoredEventType[] = [];
        const left: number[] = [];
        for (const resealed of events) {
          const { position, payload, person, schemaVersion } = resealed;
          const event = held.get(position);
          if (
            resealed.from !== undefined &&
            (event === undefined || !holdsResealedFrom(event, resealed))
          ) {
            left.push(position);
            continue;
          }
          const rows = await tx.all(
            `UPDATE ${table} SET "payload" = $1, "person" = $2, "metadata" = CASE WHEN $4::integer IS NULL THEN "metadata" ELSE jsonb_set("metadata", '{schemaVersion}', to_jsonb($4::integer)) END WHERE "position" = $3 RETURNING "aggregate_type", "type", "version"`,
            [postgresqlDialect.encode("json", payload), person, position, schemaVersion ?? null],
          );
          if (rows.length === 0) {
            left.push(position);
            continue;
          }
          if (schemaVersion === undefined) continue;
          const [opening] = await tx.all(
            openedEventStatement({ dialect: postgresqlDialect, events: table }),
            [position],
          );
          kinds.push(
            ...rows.map((row) =>
              eventTypeOfRow({ ...row, schema_version: schemaVersion, opened: opening?.opened }),
            ),
          );
        }
        await record(tx, kinds);
        return left;
      }),
  };
};
