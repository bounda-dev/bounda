import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { ForgottenRunner } from "../forgotten-app.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import { HOLD_MS } from "../personal-data/hold.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import { LEASE_MS } from "../shared/lease.ts";
import type { KeyCopies } from "./key-copies.ts";

export interface CreateForgettingRecordArgs {
  readonly hierarchy: KeyHierarchy | null;
  readonly tenant: string;
  readonly keyCopies: Pick<KeyCopies, "copiesRemoved">;
  // What this instance runs once it knows the tenant forgotten, `null` until then.
  readonly forgottenRunner: () => Pick<ForgottenRunner, "forgettingRecorded"> | null;
  readonly recordAccess: RecordAccess;
  readonly clock: Clock;
  readonly logger: Logger;
}

// The record of the tenant's forgetting in the access log, which one instance takes.
export interface ForgettingRecord {
  readonly claimant: string;
  // The forgetting `eventId` is written by a call running here, which records it.
  own(eventId: string): void;
  recordOwn(eventId: string, record: () => Promise<void>): Promise<void>;
  takeOver(keys: KeyHierarchy, now: Date): Promise<Date | null>;
}

export interface CreateForgettingRecordFunction {
  (args: CreateForgettingRecordArgs): ForgettingRecord;
}

export const createForgettingRecord: CreateForgettingRecordFunction = ({
  hierarchy,
  tenant: tenantId,
  keyCopies: { copiesRemoved },
  forgottenRunner,
  recordAccess,
  clock,
  logger,
}) => {
  // Who claims the record of a forgetting for the access log: this instance, by an id of its own,
  // which takes none of the app's ids.
  const recordClaimant = crypto.randomUUID();
  // The forgettings whose calls run here, which record them: never taken over here meanwhile.
  const ownRecords = new Set<string>();
  const claimRecord = (keys: NonNullable<typeof hierarchy>, eventId: string, now: Date) =>
    keys.tenantKeys.claimForgettingRecord({
      eventId,
      by: recordClaimant,
      now,
      until: new Date(now.getTime() + LEASE_MS),
    });
  // Once the log took it: a record still marked untaken is taken again by another instance.
  const recordTaken = (keys: NonNullable<typeof hierarchy>): Promise<void> =>
    keys.tenantKeys.settleForgettingRecord(recordClaimant, true).catch((error: unknown) => {
      logger.error(
        "the tenant's forgetting is recorded, but the tenant key store could not say so: another instance records it again",
        { tenant: tenantId, error },
      );
    });
  // The record of the call that wrote the forgetting `eventId`, taken as long as no other instance
  // took it, as one does once the claim runs out: one record of the forgetting whatever dies.
  const ownForgettingRecord = async (
    eventId: string,
    record: () => Promise<void>,
  ): Promise<void> => {
    // Written only by a call that had the keys.
    const keys = hierarchy as NonNullable<typeof hierarchy>;
    try {
      await ownRecordOf(keys, eventId, record);
    } finally {
      ownRecords.delete(eventId);
    }
  };
  const ownRecordOf = async (
    keys: NonNullable<typeof hierarchy>,
    eventId: string,
    record: () => Promise<void>,
  ): Promise<void> => {
    // A store that does not answer leaves the call recorded all the same.
    const claimed = await claimRecord(keys, eventId, clock.now()).catch(() => undefined);
    if (claimed !== undefined && "heldUntil" in claimed) {
      // Held or taken by another instance, which records it, or never written.
      if (keys.tenantKeys.forgotten()?.eventId === eventId) return;
      return record();
    }
    try {
      await record();
    } catch (error) {
      await keys.tenantKeys.settleForgettingRecord(recordClaimant, false).catch(() => undefined);
      throw error;
    }
    await recordTaken(keys);
    forgottenRunner()?.forgettingRecorded();
  };
  // Records the forgetting a call made and recorded nothing of, as one whose process died after
  // it destroyed the key, once the call no longer holds it: resolves `null` once nothing is left
  // to record, or to when to try again. Never rejects.
  const takeOverForgettingRecord = async (
    keys: NonNullable<typeof hierarchy>,
    now: Date,
  ): Promise<Date | null> => {
    try {
      const forgetting = await keys.tenantKeys.refresh().catch((error: unknown) => {
        // A record the store no longer holds, or cannot read, is not read again: said once.
        if (!(error instanceof ConfigurationError)) throw error;
        logger.error("the tenant's forgetting could not be recorded: its record cannot be read", {
          tenant: tenantId,
          error,
        });
        return null;
      });
      if (forgetting?.unrecorded === undefined) return null;
      // Its call, running here, records it; asked again once it did.
      if (ownRecords.has(forgetting.eventId)) return new Date(now.getTime() + HOLD_MS);
      const claimed = await claimRecord(keys, forgetting.eventId, now);
      if (!("claimed" in claimed)) return claimed.heldUntil;
      const keyCopies = await copiesRemoved(false);
      try {
        await recordAccess({
          operation: "forgetTenant",
          detail: {
            eventId: forgetting.eventId,
            takenOver: true,
            keyCopies: {
              removed: keyCopies.removed.length,
              refused: keyCopies.refused.length,
              unreached: keyCopies.unreached.length,
            },
          },
          actor: claimed.claimed.actor ?? undefined,
          persons: [],
          personCount: 0,
          outcome: "ok",
          error: undefined,
        });
      } catch {
        await keys.tenantKeys.settleForgettingRecord(recordClaimant, false).catch(() => undefined);
        return new Date(now.getTime() + HOLD_MS);
      }
      await recordTaken(keys);
      return null;
    } catch (error) {
      logger.error("the tenant's forgetting could not be recorded; it is tried again", {
        tenant: tenantId,
        error,
      });
      return new Date(now.getTime() + HOLD_MS);
    }
  };
  return {
    claimant: recordClaimant,
    own: (eventId) => {
      ownRecords.add(eventId);
    },
    recordOwn: ownForgettingRecord,
    takeOver: takeOverForgettingRecord,
  };
};
