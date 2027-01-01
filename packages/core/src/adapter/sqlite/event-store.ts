import { ConcurrencyError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { EventMetadata } from "../../contracts/metadata.ts";
import type { EventStore, StoredEventType } from "../index.ts";
import { checkSqlAppend } from "../sql/append-checks.ts";
import { runInOrder, type SqlDatabase, type SqlTransaction } from "../sql/database.ts";
import { sqliteDialect } from "../sql/dialect.ts";
import {
  marksOfRow,
  recordMarksStatements,
  recordSealedStatements,
  selectMarksStatement,
} from "../sql/event-marks.ts";
import { insertEventsStatements, positionsByVersion } from "../sql/event-rows.ts";
import {
  eventTypeOfRow,
  kindsOfEvents,
  openedEventStatement,
  recordEventTypesStatements,
  selectEventTypesStatement,
  streamHeadStatement,
} from "../sql/event-types.ts";
import {
  lineageNameOfRow,
  recordLineageStatements,
  selectLineageNamesStatement,
} from "../sql/lineage-names.ts";
import { holdsResealedFrom } from "../sql/resealed-from.ts";
import { checkAppendedEvents } from "../storage/append-checks.ts";

export interface CreateSqliteEventStoreArgs {
  readonly db: SqlDatabase;
  readonly table: string;
  /**
   * The catalogue of event types, which every append and reseal records in. SQLite runs one
   * write transaction at a time, so the order they record in can hold no lock against another.
   */
  readonly eventTypes: string;
  /**
   * The marks event types had, which `recordMarks` writes and `marksOf` reads.
   */
  readonly eventMarks: string;
  /**
   * The names of lineages, which `recordLineage` writes and `lineageNames` reads.
   */
  readonly lineageNames: string;
  /**
   * The key and restriction tables an append checks the persons it names against.
   */
  readonly personalKeys: string;
  readonly restrictions: string;
}

export interface CreateSqliteEventStoreFunction {
  (args: CreateSqliteEventStoreArgs): EventStore;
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
  payload: JSON.parse(String(row.payload)) as unknown,
  timestamp: String(row.timestamp),
  metadata: JSON.parse(String(row.metadata)) as EventMetadata,
  person: row.person === null ? null : String(row.person),
});

// Within the hundred parameters a Durable Object's SQLite binds to one statement.
const IDS_PER_STATEMENT = 90;

const chunksOf = (ids: readonly string[]): string[][] => {
  const chunks: string[][] = [];
  for (let left = [...new Set(ids)]; left.length > 0; left = left.slice(IDS_PER_STATEMENT)) {
    chunks.push(left.slice(0, IDS_PER_STATEMENT));
  }
  return chunks;
};

const placeholders = (chunk: readonly string[]): string => chunk.map(() => "?").join(", ");

export const createSqliteEventStore: CreateSqliteEventStoreFunction = ({
  db,
  table,
  eventTypes,
  eventMarks,
  lineageNames: lineage,
  personalKeys,
  restrictions,
}) => {
  const record = (tx: SqlTransaction, kinds: readonly StoredEventType[]): Promise<void> =>
    runInOrder(
      tx,
      recordEventTypesStatements({ dialect: sqliteDialect, table: eventTypes, kinds }),
    );
  const currentVersion = async (
    executor: Pick<SqlDatabase, "all">,
    aggregateType: string,
    aggregateId: string,
  ): Promise<number> => {
    const [row] = await executor.all(
      `SELECT COALESCE(MAX("version"), 0) AS "version" FROM ${table} WHERE "aggregate_type" = ? AND "aggregate_id" = ?`,
      [aggregateType, aggregateId],
    );
    return Number(row?.version ?? 0);
  };

  return {
    // The single writer orders a `forget` or `restrict` before the check or after the write.
    append: (args) =>
      db.write(async (tx) => {
        checkAppendedEvents(args);
        const { aggregateType, aggregateId, expectedVersion, events } = args;
        // Whether the stream already holds an event the runtime did not write matters only to an
        // append of one.
        const owned = events.some(({ metadata }) => !metadata.system);
        const [head] = await tx.all(
          streamHeadStatement({ dialect: sqliteDialect, events: table, held: owned }),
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
        await checkSqlAppend({
          tx,
          dialect: sqliteDialect,
          tables: { personalKeys, restrictions },
          args,
        });
        const rows: Record<string, unknown>[] = [];
        for (const { sql, params } of insertEventsStatements({
          dialect: sqliteDialect,
          table,
          events,
          encodeJson: (value) => JSON.stringify(value),
        })) {
          rows.push(...(await tx.all(sql, params)));
        }
        await record(tx, kindsOfEvents(events, Number(head?.held ?? 0) !== 0));
        const positions = positionsByVersion(rows);
        const stored = events.map((event) => ({
          ...event,
          position: positions.get(event.version) as number,
        }));
        return { version: actualVersion + stored.length, events: stored };
      }),
    // A load of the whole stream reads one statement, whose last row is the head. A window is read
    // after the head and bounded by it: outside a transaction, an append landing between the two
    // reads would otherwise report a head past the events returned.
    load: async ({ aggregateType, aggregateId, fromVersion = 1, toVersion }) => {
      if (fromVersion <= 1 && toVersion === undefined) {
        const rows = await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE "aggregate_type" = ? AND "aggregate_id" = ? ORDER BY "version"`,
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
              `SELECT ${COLUMNS} FROM ${table} WHERE "aggregate_type" = ? AND "aggregate_id" = ? AND "version" >= ? AND "version" <= ? ORDER BY "version"`,
              [aggregateType, aggregateId, fromVersion, last],
            );
      return { events: rows.map(toStoredEvent), version };
    },
    readOne: async ({ aggregateType, aggregateId, eventId }) => {
      const [row] = await db.all(
        `SELECT ${COLUMNS} FROM ${table} WHERE "id" = ? AND "aggregate_type" = ? AND "aggregate_id" = ?`,
        [eventId, aggregateType, aggregateId],
      );
      return row === undefined ? null : toStoredEvent(row);
    },
    readAll: async ({ afterPosition, limit, skip }) =>
      (
        await (skip === undefined
          ? db.all(
              `SELECT ${COLUMNS} FROM ${table} WHERE "position" > ? ORDER BY "position" LIMIT ?`,
              [afterPosition, limit],
            )
          : db.all(
              `SELECT ${COLUMNS} FROM ${table} WHERE "position" > ? AND "position" <= ? AND ("aggregate_type", "type") NOT IN (SELECT json_extract("value", '$[0]'), json_extract("value", '$[1]') FROM json_each(?)) ORDER BY "position" LIMIT ?`,
              [
                afterPosition,
                skip.through,
                JSON.stringify(skip.kinds.map(({ aggregateType, type }) => [aggregateType, type])),
                limit,
              ],
            ))
      ).map(toStoredEvent),
    readByPerson: async ({ person, afterPosition, limit }) =>
      (
        await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE "person" = ? AND "position" > ? ORDER BY "position" LIMIT ?`,
          [person, afterPosition, limit],
        )
      ).map(toStoredEvent),
    firstPositions: async (persons) => {
      const first = new Map<string, number>();
      for (const chunk of chunksOf(persons)) {
        const rows = await db.all(
          `SELECT "person", MIN("position") AS "position" FROM ${table} WHERE "person" IN (${placeholders(chunk)}) GROUP BY "person"`,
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
          `SELECT ${COLUMNS} FROM ${table} WHERE "aggregate_type" = ? AND "aggregate_id" IN (${placeholders(chunk)}) ORDER BY "aggregate_id", "version"`,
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
    types: async () =>
      (await db.all(selectEventTypesStatement(eventTypes), [])).map(eventTypeOfRow),
    recordMarks: ({ marks, at }) =>
      db.write(async (tx) => {
        for (const { sql, params } of recordMarksStatements({
          dialect: sqliteDialect,
          table: eventMarks,
          marks,
          at,
        })) {
          await tx.run(sql, params);
        }
      }),
    marksOf: async (of) => {
      const { sql, params } = selectMarksStatement({
        dialect: sqliteDialect,
        table: eventMarks,
        of,
      });
      return (await db.all(sql, params)).map(marksOfRow);
    },
    recordSealed: ({ sets, through }) =>
      db.write(async (tx) => {
        for (const { sql, params } of recordSealedStatements({
          dialect: sqliteDialect,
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
          dialect: sqliteDialect,
          table: lineage,
          names,
        })) {
          await tx.run(sql, params);
        }
      }),
    reseal: (events) =>
      db.write(async (tx) => {
        const kinds: StoredEventType[] = [];
        const left: number[] = [];
        for (const resealed of events) {
          const { position, payload, person, schemaVersion } = resealed;
          if (resealed.from !== undefined) {
            const [row] = await tx.all(`SELECT ${COLUMNS} FROM ${table} WHERE "position" = ?`, [
              position,
            ]);
            if (row === undefined || !holdsResealedFrom(toStoredEvent(row), resealed)) {
              left.push(position);
              continue;
            }
          }
          const rows = await tx.all(
            `UPDATE ${table} SET "payload" = ?, "person" = ?, "metadata" = CASE WHEN ? IS NULL THEN "metadata" ELSE json_set("metadata", '$.schemaVersion', ?) END WHERE "position" = ? RETURNING "aggregate_type", "type", "version"`,
            [
              JSON.stringify(payload),
              person,
              schemaVersion ?? null,
              schemaVersion ?? null,
              position,
            ],
          );
          if (rows.length === 0) {
            left.push(position);
            continue;
          }
          if (schemaVersion === undefined) continue;
          const [opening] = await tx.all(
            openedEventStatement({ dialect: sqliteDialect, events: table }),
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
