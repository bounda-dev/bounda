import { ClaimLostError } from "@bounda-dev/core";
import type {
  ClaimRecord,
  ClaimStatus,
  InboxLedger,
  SettleClaimArgs,
} from "@bounda-dev/core/adapter";
import type { PostgresqlDatabase } from "./database.ts";

export interface CreatePostgresqlInboxLedgerArgs {
  readonly db: PostgresqlDatabase;
  readonly table: string;
}

export interface CreatePostgresqlInboxLedgerFunction {
  (args: CreatePostgresqlInboxLedgerArgs): InboxLedger;
}

const toRecord = (row: Record<string, unknown>): ClaimRecord => ({
  handler: String(row.handler),
  eventId: String(row.event_id),
  status: String(row.status) as ClaimStatus,
  attempts: Number(row.attempts),
  claimedAt: String(row.claimed_at),
  ...(row.claim_id === null || row.claim_id === undefined ? {} : { claimId: String(row.claim_id) }),
  ...(row.last_error === null || row.last_error === undefined
    ? {}
    : { lastError: String(row.last_error) }),
});

/**
 * `tryClaim` is a single upsert: PostgreSQL locks the conflicting row, so exactly one racing
 * claimer gets it back. Settling or renewing by claim id updates only the row that still carries it.
 */
export const createPostgresqlInboxLedger: CreatePostgresqlInboxLedgerFunction = ({ db, table }) => {
  const settle = async (
    set: string,
    params: readonly unknown[],
    { handler, eventId, claimId }: SettleClaimArgs,
  ): Promise<void> => {
    const at = (offset: number) => `$${params.length + offset}`;
    if (claimId === undefined) {
      await db.run(
        `UPDATE ${table} SET ${set} WHERE "handler" = ${at(1)} AND "event_id" = ${at(2)}`,
        [...params, handler, eventId],
      );
      return;
    }
    const rows = await db.all(
      `UPDATE ${table} SET ${set} WHERE "handler" = ${at(1)} AND "event_id" = ${at(2)} AND "claim_id" = ${at(3)} RETURNING "claim_id"`,
      [...params, handler, eventId, claimId],
    );
    if (rows.length === 0) throw new ClaimLostError({ handler, eventId });
  };

  return {
    tryClaim: async ({ handler, eventId, now, leaseMs }) => {
      const expiredBefore = new Date(now.getTime() - leaseMs).toISOString();
      const [row] = await db.all(
        `INSERT INTO ${table} ("handler", "event_id", "status", "attempts", "claimed_at", "claim_id") VALUES ($1, $2, 'pending', 1, $3, gen_random_uuid()::text)
       ON CONFLICT ("handler", "event_id") DO UPDATE SET
         "status" = 'pending',
         "attempts" = ${table}."attempts" + 1,
         "claimed_at" = excluded."claimed_at",
         "claim_id" = excluded."claim_id"
       WHERE ${table}."status" = 'failed' OR (${table}."status" = 'pending' AND ${table}."claimed_at" < $4)
       RETURNING "claim_id"`,
        [handler, eventId, now.toISOString(), expiredBefore],
      );
      return row === undefined ? null : String(row.claim_id);
    },
    complete: (args) => settle(`"status" = 'succeeded'`, [], args),
    fail: (args) => settle(`"status" = 'failed', "last_error" = $1`, [args.error], args),
    release: (args) =>
      settle(
        `"status" = 'failed', "attempts" = "attempts" - 1, "last_error" = $1`,
        [args.error],
        args,
      ),
    renew: (args) => settle(`"claimed_at" = $1`, [args.now.toISOString()], args),
    get: async ({ handler, eventId }) => {
      const [row] = await db.all(
        `SELECT "handler", "event_id", "status", "attempts", "claimed_at", "claim_id", "last_error" FROM ${table} WHERE "handler" = $1 AND "event_id" = $2`,
        [handler, eventId],
      );
      return row === undefined ? null : toRecord(row);
    },
  };
};
