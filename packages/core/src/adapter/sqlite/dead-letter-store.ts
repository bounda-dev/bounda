import { DeadLetterSettledError } from "../../contracts/errors.ts";
import type {
  DeadLetterErrorType,
  DeadLetterKind,
  DeadLetterStatus,
  DeadLetterStore,
  KeyedPerson,
  ListDeadLettersArgs,
  StoredDeadLetter,
} from "../index.ts";
import type { SqlDatabase } from "../sql/database.ts";
import {
  byFirstFailure,
  decodeErrorText,
  decodeReadPersons,
  encodeErrorText,
} from "../sql/dead-letters.ts";
import { naming, outsideKept } from "./held-keys.ts";
import { PERSON_INDEXED, readingLetter } from "./schema.ts";

export interface CreateSqliteDeadLetterStoreArgs {
  readonly db: SqlDatabase;
  readonly table: string;
  // Where the rows that name a person are indexed by person.
  readonly personRows: string;
  // The storage's restrictions table, which `purge` and `removeHeld` check in their statement.
  readonly restrictions: string;
}

export interface CreateSqliteDeadLetterStoreFunction {
  (args: CreateSqliteDeadLetterStoreArgs): DeadLetterStore;
}

const COLUMNS =
  '"id", "kind", "handler", "event_id", "event_type", "aggregate_type", "aggregate_id", "person", "error_type", "error_name", "error_code", "error_message", "error_stack", "attempts", "first_failed_at", "last_failed_at", "status", "resolved_at", "payload", "persons", "state_person", "read_persons", "instance_id", "schema_version", "scheduled_at"';

const personsOf = (row: Record<string, unknown>): { persons?: KeyedPerson[] } => {
  const persons = JSON.parse(String(row.persons)) as KeyedPerson[];
  return persons.length === 0 ? {} : { persons };
};

const toLetter = (row: Record<string, unknown>): StoredDeadLetter => ({
  id: String(row.id),
  kind: String(row.kind) as DeadLetterKind,
  handler: String(row.handler),
  eventId: String(row.event_id),
  eventType: String(row.event_type),
  aggregateType: String(row.aggregate_type),
  aggregateId: String(row.aggregate_id),
  person: row.person === null || row.person === undefined ? null : String(row.person),
  ...(row.state_person === null || row.state_person === undefined
    ? {}
    : { statePerson: String(row.state_person) }),
  ...(row.instance_id === null || row.instance_id === undefined
    ? {}
    : { instanceId: String(row.instance_id) }),
  ...decodeReadPersons(row.read_persons),
  errorType: String(row.error_type) as DeadLetterErrorType,
  errorName: String(row.error_name),
  ...(row.error_code === null || row.error_code === undefined
    ? {}
    : { errorCode: String(row.error_code) }),
  errorMessage: decodeErrorText(row.error_message),
  ...(row.error_stack === null || row.error_stack === undefined
    ? {}
    : { errorStack: decodeErrorText(row.error_stack) }),
  attempts: Number(row.attempts),
  firstFailedAt: String(row.first_failed_at),
  lastFailedAt: String(row.last_failed_at),
  status: String(row.status) as DeadLetterStatus,
  ...(row.resolved_at === null || row.resolved_at === undefined
    ? {}
    : { resolvedAt: String(row.resolved_at) }),
  ...(row.payload === null || row.payload === undefined
    ? {}
    : { payload: JSON.parse(String(row.payload)) as unknown }),
  ...(row.schema_version === null || row.schema_version === undefined
    ? {}
    : { schemaVersion: Number(row.schema_version) }),
  ...(row.scheduled_at === null || row.scheduled_at === undefined
    ? {}
    : { scheduledAt: String(row.scheduled_at) }),
  ...personsOf(row),
});

const filters = (
  args: ListDeadLettersArgs,
): { readonly sql: string; readonly params: unknown[] } => {
  const clauses: string[] = [];
  const params: unknown[] = [];
  for (const [column, value] of [
    ["kind", args.kind],
    ["handler", args.handler],
    ["status", args.status],
  ] as const) {
    if (value !== undefined) {
      clauses.push(`"${column}" = ?`);
      params.push(value);
    }
  }
  return { sql: clauses.length === 0 ? "" : ` WHERE ${clauses.join(" AND ")}`, params };
};

export const createSqliteDeadLetterStore: CreateSqliteDeadLetterStoreFunction = ({
  db,
  table,
  personRows,
  restrictions,
}) => {
  const names = naming({ personRows, indexed: PERSON_INDEXED.deadLetters });
  const reading = readingLetter(personRows);
  // A condition true for a letter, the row `l`, that names a person with a restriction.
  const held = `EXISTS (SELECT 1 FROM ${restrictions} AS "r" WHERE "r"."person" IN ("l"."person", "l"."state_person") OR "r"."person" IN (SELECT "value" FROM json_each("l"."read_persons")) OR "r"."person" IN (SELECT json_extract("value", '$.person') FROM json_each("l"."persons")))`;
  const firstResolvedAt = async (holding: boolean): Promise<Date | null> => {
    const [row] = await db.all(
      `SELECT "resolved_at" FROM ${table} AS "l" WHERE "resolved_at" IS NOT NULL AND ${holding ? "" : "NOT "}${held} ORDER BY "resolved_at" LIMIT 1`,
      [],
    );
    return row === undefined ? null : new Date(String(row.resolved_at));
  };
  const get = async (id: string): Promise<StoredDeadLetter | null> => {
    const [row] = await db.all(`SELECT ${COLUMNS} FROM ${table} WHERE "id" = ?`, [id]);
    return row === undefined ? null : toLetter(row);
  };

  return {
    add: async (letter) => {
      await db.run(
        `INSERT INTO ${table} (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'failed', NULL, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT ("id") DO NOTHING`,
        [
          letter.id,
          letter.kind,
          letter.handler,
          letter.eventId,
          letter.eventType,
          letter.aggregateType,
          letter.aggregateId,
          letter.person,
          letter.errorType,
          letter.errorName,
          letter.errorCode ?? null,
          encodeErrorText(letter.errorMessage),
          letter.errorStack === undefined ? null : encodeErrorText(letter.errorStack),
          letter.attempts,
          letter.firstFailedAt,
          letter.lastFailedAt,
          letter.payload === undefined ? null : JSON.stringify(letter.payload),
          JSON.stringify(letter.persons ?? []),
          letter.statePerson ?? null,
          JSON.stringify(letter.readPersons ?? []),
          letter.instanceId ?? null,
          letter.schemaVersion ?? null,
          letter.scheduledAt ?? null,
        ],
      );
      return (await get(letter.id)) as StoredDeadLetter;
    },
    get,
    list: async (args = {}) => {
      const where = filters(args);
      const rows = await db.all(
        `SELECT ${COLUMNS} FROM ${table}${where.sql} ORDER BY "first_failed_at", "id" LIMIT ? OFFSET ?`,
        [...where.params, args.limit ?? -1, args.offset ?? 0],
      );
      return rows.map(toLetter);
    },
    count: async (args = {}) => {
      const where = filters(args);
      const [row] = await db.all(
        `SELECT COUNT(*) AS "count" FROM ${table}${where.sql}`,
        where.params,
      );
      return Number(row?.count ?? 0);
    },
    listFailed: async ({ person, errorCode }) =>
      (
        await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE "status" = 'failed' AND "person" = ? AND "error_code" = ? ORDER BY "first_failed_at", "id"`,
          [person, errorCode],
        )
      ).map(toLetter),
    updateStatus: async (id, status, at) => {
      const updated = await db.all(
        `UPDATE ${table} SET "status" = ?, "resolved_at" = ? WHERE "id" = ? AND "status" = 'failed' RETURNING "id"`,
        [status, at.toISOString(), id],
      );
      if (updated.length === 0) throw new DeadLetterSettledError({ id });
    },
    remove: (id) => db.run(`DELETE FROM ${table} WHERE "id" = ?`, [id]),
    reseal: (
      id,
      {
        person,
        statePerson,
        readPersons,
        errorMessage,
        errorStack,
        payload,
        persons,
        schemaVersion,
      },
    ) =>
      db.run(
        `UPDATE ${table} SET "person" = ?, "state_person" = ?, "read_persons" = ?, "error_message" = ?, "error_stack" = ?, "payload" = ?, "persons" = ?, "schema_version" = COALESCE(?, "schema_version") WHERE "id" = ?`,
        [
          person,
          statePerson ?? null,
          JSON.stringify(readPersons ?? []),
          encodeErrorText(errorMessage),
          errorStack === undefined ? null : encodeErrorText(errorStack),
          payload === undefined ? null : JSON.stringify(payload),
          JSON.stringify(persons ?? []),
          schemaVersion ?? null,
          id,
        ],
      ),
    listByPerson: async ({ person, after, limit }) =>
      (
        await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE ("person" = ? OR "state_person" = ? OR ${reading} OR ${names}) AND (? IS NULL OR "id" > ?) ORDER BY "id" LIMIT ?`,
          [person, person, person, person, after ?? null, after ?? null, limit ?? -1],
        )
      ).map(toLetter),
    scan: async ({ after, limit }) =>
      (
        await db.all(
          after === undefined
            ? `SELECT ${COLUMNS} FROM ${table} ORDER BY "id" LIMIT ?`
            : `SELECT ${COLUMNS} FROM ${table} WHERE "id" > ? ORDER BY "id" LIMIT ?`,
          after === undefined ? [limit] : [after, limit],
        )
      ).map(toLetter),
    forget: async (person, keep = []) =>
      (
        await db.all(
          `DELETE FROM ${table} WHERE ${names} AND ${outsideKept(table)} RETURNING ${COLUMNS}`,
          [person, person, JSON.stringify(keep)],
        )
      )
        .map(toLetter)
        .sort(byFirstFailure),
    firstResolvedAt: () => firstResolvedAt(false),
    firstHeldAt: () => firstResolvedAt(true),
    purge: async ({ resolvedBy, limit }) =>
      (
        await db.all(
          `DELETE FROM ${table} WHERE "id" IN (SELECT "id" FROM ${table} AS "l" WHERE "resolved_at" <= ? AND NOT ${held} ORDER BY "resolved_at", "id" LIMIT ?) RETURNING "id"`,
          [resolvedBy.toISOString(), limit],
        )
      ).length,
    listHeld: async ({ resolvedBy, after, limit }) =>
      (
        await db.all(
          `SELECT ${COLUMNS} FROM ${table} AS "l" WHERE "resolved_at" <= ? AND ${held} AND (? IS NULL OR "id" > ?) ORDER BY "id" LIMIT ?`,
          [resolvedBy.toISOString(), after ?? null, after ?? null, limit],
        )
      ).map(toLetter),
    removeHeld: async (letter, unlessRestricted) => {
      const unless =
        unlessRestricted.length === 0
          ? ""
          : ` AND NOT EXISTS (SELECT 1 FROM ${restrictions} WHERE "person" IN (${unlessRestricted.map(() => "?").join(", ")}))`;
      const removed = await db.all(
        `DELETE FROM ${table} WHERE "id" = ? AND "resolved_at" = ? AND json("error_message") = json(?) AND json("persons") = json(?)${unless} RETURNING "id"`,
        [
          letter.id,
          letter.resolvedAt ?? null,
          encodeErrorText(letter.errorMessage),
          JSON.stringify(letter.persons ?? []),
          ...unlessRestricted,
        ],
      );
      return removed.length > 0;
    },
    failedByHandler: async () =>
      (
        await db.all(
          `SELECT "kind", "handler", count(*) AS "count" FROM ${table} WHERE "status" = 'failed' GROUP BY "kind", "handler" ORDER BY "kind", "handler"`,
          [],
        )
      ).map((row) => ({
        kind: String(row.kind) as DeadLetterKind,
        handler: String(row.handler),
        count: Number(row.count),
      })),
    clear: (keepEventId) =>
      db.run(`DELETE FROM ${table} WHERE ? IS NULL OR "event_id" <> ?`, [
        keepEventId ?? null,
        keepEventId ?? null,
      ]),
  };
};
