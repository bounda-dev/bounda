import type { Clock } from "../../contracts/clock.ts";
import type { DeadLetterRetention } from "../dead-letters/retention.ts";
import type { SubscriberFailureRetention } from "../dispatch/failure-retention.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { PersonalDataBackfill } from "../personal-data/backfill.ts";
import type { ForgetLedgerReconciliation } from "../personal-data/reconciliation.ts";
import type { RetentionSweep } from "../personal-data/retention.ts";
import type { SettledScrubs } from "../read-model/settled-scrubs.ts";
import type { StrandedReadModels } from "../read-model/stranded-read-models.ts";
import type { ScheduledCommandWorker } from "../scheduler/worker.ts";
import type { Rekeying } from "./rekeying.ts";
import type { RestoreSettlement } from "./restore-settlement.ts";

export interface CreateDueTimesArgs extends Rekeying {
  readonly retention: RetentionSweep | undefined;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly backfill: PersonalDataBackfill | undefined;
  readonly storage: Pick<AppStorage, "scheduler">;
  readonly worker: Pick<ScheduledCommandWorker, "leaseMs">;
  readonly letterRetention: Pick<DeadLetterRetention, "nextDueAt">;
  readonly failureRetention: Pick<SubscriberFailureRetention, "nextDueAt">;
  readonly restoring: Pick<RestoreSettlement, "retryAt">;
  readonly stranded: Pick<StrandedReadModels, "nextDueAt">;
  readonly settledScrubs: Pick<SettledScrubs, "due">;
  readonly clock: Clock;
}

export interface DueTimes {
  scheduledDueAt(): Promise<Date | null>;
  nextDueAt(): Promise<Date | null>;
  nextRetryAt(): Promise<Date | null>;
}

export interface CreateDueTimesFunction {
  (args: CreateDueTimesArgs): DueTimes;
}

export const createDueTimes: CreateDueTimesFunction = ({
  storage,
  worker,
  retention,
  letterRetention,
  failureRetention,
  rotation,
  reseal,
  reconciliation,
  backfill,
  restoring,
  stranded,
  settledScrubs,
  clock,
}) => {
  const scheduledDueAt = (): Promise<Date | null> =>
    storage.scheduler.nextDueAt({ leaseMs: worker.leaseMs });
  // A test app's `runUntilIdle` moves its clock to what `scheduledDueAt` says, never to a
  // retention deadline: that would forget every person the test created.
  const nextDueAt = async (): Promise<Date | null> => {
    // Nothing scheduled runs while a restore waits for the ledger, which is what is due then.
    const due = await Promise.all([
      restoring.retryAt() ?? scheduledDueAt(),
      retention?.nextDueAt() ?? null,
      letterRetention.nextDueAt(),
      failureRetention.nextDueAt(),
      rotation?.nextDueAt() ?? null,
      reseal?.nextDueAt() ?? null,
      reconciliation?.nextDueAt() ?? null,
      backfill?.nextDueAt() ?? null,
      stranded.nextDueAt(clock.now()),
      settledScrubs.due().then((left) => (left ? clock.now() : null)),
    ]);
    return due.reduce<Date | null>(
      (earliest, at) =>
        at === null || (earliest !== null && earliest.getTime() <= at.getTime()) ? earliest : at,
      null,
    );
  };
  // A scheduled command that failed waits for its retry with its attempts counted; scheduling it
  // anew counts them from zero, so a retry that no longer waits is not taken for one.
  const nextRetryAt = async (): Promise<Date | null> => {
    const now = clock.now().getTime();
    const times = (await storage.scheduler.list())
      .filter((entry) => entry.attempts > 0)
      .map((entry) => Date.parse(entry.executeAt))
      .filter((at) => at > now);
    return times.length === 0 ? null : new Date(Math.min(...times));
  };
  return { scheduledDueAt, nextDueAt, nextRetryAt };
};
