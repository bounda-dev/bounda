import { ScheduledClaimLostError } from "../../contracts/errors.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import type {
  ClaimedCommand,
  KeyedPerson,
  ScheduledClaim,
  ScheduledCommand,
  Scheduler,
} from "../index.ts";
import type { SqlDatabase } from "../sql/database.ts";
import { byExecuteAt, earliestDue } from "../sql/index.ts";
import { naming, outsideKept } from "./held-keys.ts";
import { PERSON_INDEXED } from "./schema.ts";

export interface CreateSqliteSchedulerArgs {
  readonly db: SqlDatabase;
  readonly table: string;
  // Where the rows that name a person are indexed by person.
  readonly personRows: string;
}

export interface CreateSqliteSchedulerFunction {
  (args: CreateSqliteSchedulerArgs): Scheduler;
}

const COLUMNS =
  '"dedupe_key", "command_type", "aggregate_id", "payload", "execute_at", "context", "attempts", "persons", "scheduled_at", "schema_version"';

const toScheduled = (row: Record<string, unknown>): ScheduledCommand => {
  const persons = JSON.parse(String(row.persons)) as KeyedPerson[];
  return {
    dedupeKey: String(row.dedupe_key),
    command: {
      type: String(row.command_type),
      aggregateId: String(row.aggregate_id),
      payload: JSON.parse(String(row.payload)) as unknown,
    },
    executeAt: String(row.execute_at),
    ...(row.scheduled_at === null || row.scheduled_at === undefined
      ? {}
      : { scheduledAt: String(row.scheduled_at) }),
    schemaVersion: Number(row.schema_version),
    context: JSON.parse(String(row.context)) as CausationContext,
    attempts: Number(row.attempts),
    ...(persons.length === 0 ? {} : { persons }),
  };
};

const toClaimed = (row: Record<string, unknown>): ClaimedCommand => ({
  ...toScheduled(row),
  revision: Number(row.revision),
  claimId: String(row.claim_id),
});

export const createSqliteScheduler: CreateSqliteSchedulerFunction = ({ db, table, personRows }) => {
  const names = naming({ personRows, indexed: PERSON_INDEXED.scheduledCommands });
  // A fenced write that matched nothing met either a reschedule, whose row still has the claim to
  // release, or a row without the `claim_id`: then the claim is lost.
  const releaseUnless = async (
    fenced: readonly unknown[],
    claim: ScheduledClaim,
  ): Promise<void> => {
    if (fenced.length > 0) return;
    const released = await db.all(
      `UPDATE ${table} SET "claimed_at" = NULL, "claim_id" = NULL WHERE "dedupe_key" = ? AND "claim_id" = ? RETURNING "dedupe_key"`,
      [claim.dedupeKey, claim.claimId],
    );
    if (released.length === 0) throw new ScheduledClaimLostError(claim.dedupeKey);
  };

  const drop = async (claim: ScheduledClaim): Promise<void> =>
    releaseUnless(
      await db.all(
        `DELETE FROM ${table} WHERE "dedupe_key" = ? AND "claim_id" = ? AND "revision" = ? RETURNING "dedupe_key"`,
        [claim.dedupeKey, claim.claimId, claim.revision],
      ),
      claim,
    );

  return {
    schedule: ({
      dedupeKey,
      command,
      executeAt,
      scheduledAt,
      schemaVersion = 1,
      context,
      keepTimingOfSameCommand,
      persons = [],
    }) =>
      db.run(
        `INSERT INTO ${table} (${COLUMNS}, "claimed_at", "last_error", "revision") VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, NULL, NULL, 0)
       ON CONFLICT ("dedupe_key") DO UPDATE SET
         "command_type" = excluded."command_type",
         "aggregate_id" = excluded."aggregate_id",
         "payload" = excluded."payload",
         "execute_at" = excluded."execute_at",
         "context" = excluded."context",
         "persons" = excluded."persons",
         "scheduled_at" = excluded."scheduled_at",
         "schema_version" = excluded."schema_version",
         "attempts" = 0,
         "last_error" = NULL,
         "revision" = ${table}."revision" + 1
       WHERE NOT (
         ${table}."command_type" = excluded."command_type"
         AND ${table}."aggregate_id" = excluded."aggregate_id"
         AND ${table}."payload" = excluded."payload"
         AND ${table}."schema_version" = excluded."schema_version"
         ${keepTimingOfSameCommand === true ? "" : `AND ${table}."execute_at" = excluded."execute_at"`}
         AND ${table}."context" = excluded."context"
         AND ${table}."persons" = excluded."persons"
       )`,
        [
          dedupeKey,
          command.type,
          command.aggregateId,
          JSON.stringify(command.payload),
          executeAt.toISOString(),
          JSON.stringify(context),
          JSON.stringify(persons),
          scheduledAt.toISOString(),
          schemaVersion,
        ],
      ),
    cancel: (dedupeKey) => db.run(`DELETE FROM ${table} WHERE "dedupe_key" = ?`, [dedupeKey]),
    // One statement, so concurrent workers never claim the same command.
    claimDue: async ({ now, limit, leaseMs }) => {
      const nowIso = now.toISOString();
      const expiredBefore = new Date(now.getTime() - leaseMs).toISOString();
      const rows = await db.all(
        `UPDATE ${table} SET
         "attempts" = CASE WHEN "claimed_at" IS NULL THEN "attempts" ELSE "attempts" + 1 END,
         "claimed_at" = ?,
         "claim_id" = lower(hex(randomblob(16)))
       WHERE "dedupe_key" IN (
         SELECT "dedupe_key" FROM ${table}
         WHERE "execute_at" <= ? AND ("claimed_at" IS NULL OR "claimed_at" < ?)
         ORDER BY "execute_at", "dedupe_key" LIMIT ?
       )
       RETURNING ${COLUMNS}, "revision", "claim_id"`,
        [nowIso, nowIso, expiredBefore, limit],
      );
      return rows.map(toClaimed).sort(byExecuteAt);
    },
    // Two minimums the indexes answer without a scan: the Durable Object asks after every command.
    nextDueAt: async ({ leaseMs }) => {
      const [row] = await db.all(
        `SELECT (SELECT MIN("execute_at") FROM ${table} WHERE "claimed_at" IS NULL) AS "unclaimed", (SELECT MIN("claimed_at") FROM ${table} WHERE "claimed_at" IS NOT NULL) AS "claimed"`,
        [],
      );
      return earliestDue({ unclaimed: row?.unclaimed, claimed: row?.claimed, leaseMs });
    },
    complete: drop,
    fail: async ({ claim, error, retryAt }) => {
      if (retryAt === undefined) {
        await drop(claim);
        return;
      }
      await releaseUnless(
        await db.all(
          `UPDATE ${table} SET "execute_at" = ?, "attempts" = "attempts" + 1, "claimed_at" = NULL, "claim_id" = NULL, "last_error" = ?
         WHERE "dedupe_key" = ? AND "claim_id" = ? AND "revision" = ? RETURNING "dedupe_key"`,
          [retryAt.toISOString(), error, claim.dedupeKey, claim.claimId, claim.revision],
        ),
        claim,
      );
    },
    defer: async ({ claim, executeAt }) => {
      await releaseUnless(
        await db.all(
          `UPDATE ${table} SET "execute_at" = ?, "claimed_at" = NULL, "claim_id" = NULL
         WHERE "dedupe_key" = ? AND "claim_id" = ? AND "revision" = ? RETURNING "dedupe_key"`,
          [executeAt.toISOString(), claim.dedupeKey, claim.claimId, claim.revision],
        ),
        claim,
      );
    },
    renew: async ({ claim, now }) => {
      const renewed = await db.all(
        `UPDATE ${table} SET "claimed_at" = ? WHERE "dedupe_key" = ? AND "claim_id" = ? RETURNING "dedupe_key"`,
        [now.toISOString(), claim.dedupeKey, claim.claimId],
      );
      if (renewed.length === 0) throw new ScheduledClaimLostError(claim.dedupeKey);
    },
    // The payload was written by `JSON.stringify` and read back with `JSON.parse`, so writing the
    // one read again gives the same text.
    reseal: ({ dedupeKey, from, payload, persons, schemaVersion }) =>
      schemaVersion === undefined
        ? db.run(
            `UPDATE ${table} SET "payload" = ?, "persons" = ? WHERE "dedupe_key" = ? AND "payload" = ?`,
            [JSON.stringify(payload), JSON.stringify(persons), dedupeKey, JSON.stringify(from)],
          )
        : db.run(
            `UPDATE ${table} SET "payload" = ?, "persons" = ?, "schema_version" = ? WHERE "dedupe_key" = ? AND "payload" = ? AND "schema_version" = ?`,
            [
              JSON.stringify(payload),
              JSON.stringify(persons),
              schemaVersion.to,
              dedupeKey,
              JSON.stringify(from),
              schemaVersion.from,
            ],
          ),
    list: async ({ limit, offset = 0 } = {}) =>
      (
        await db.all(
          `SELECT ${COLUMNS} FROM ${table} ORDER BY "execute_at", "dedupe_key" LIMIT ? OFFSET ?`,
          [limit ?? -1, offset],
        )
      ).map(toScheduled),
    get: async (dedupeKey) => {
      const [row] = await db.all(`SELECT ${COLUMNS} FROM ${table} WHERE "dedupe_key" = ?`, [
        dedupeKey,
      ]);
      return row === undefined ? null : toScheduled(row);
    },
    listByPerson: async ({ person, after, limit }) =>
      (
        await db.all(
          `SELECT ${COLUMNS} FROM ${table} WHERE ${names} AND (? IS NULL OR "dedupe_key" > ?) ORDER BY "dedupe_key" LIMIT ?`,
          [person, after ?? null, after ?? null, limit ?? -1],
        )
      ).map(toScheduled),
    scan: async ({ after, limit }) =>
      (
        await db.all(
          after === undefined
            ? `SELECT ${COLUMNS} FROM ${table} ORDER BY "dedupe_key" LIMIT ?`
            : `SELECT ${COLUMNS} FROM ${table} WHERE "dedupe_key" > ? ORDER BY "dedupe_key" LIMIT ?`,
          after === undefined ? [limit] : [after, limit],
        )
      ).map(toScheduled),
    forget: async (person, keep = []) =>
      (
        await db.all(
          `DELETE FROM ${table} WHERE ${names} AND ${outsideKept(table)} RETURNING ${COLUMNS}`,
          [person, person, JSON.stringify(keep)],
        )
      )
        .map(toScheduled)
        .sort(byExecuteAt),
  };
};
