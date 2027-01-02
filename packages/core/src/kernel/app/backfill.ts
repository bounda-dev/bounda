import type { Storage } from "../../adapter/adapter.ts";
import type { ErrorText, ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import {
  type CreateBackfillLeaseArgs,
  type CreatePersonalDataBackfillArgs,
  createBackfillLease,
  createPersonalDataBackfill,
  type PersonalDataBackfill,
} from "../personal-data/backfill.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type {
  ForgetLedgerSettling,
  RetentionDueFunction,
} from "../personal-data/reconciliation.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { SettledScrubs } from "../read-model/settled-scrubs.ts";
import type { TracerFunction } from "../telemetry.ts";

export interface TakeBackfillLeaseArgs {
  // The database as the adapter opened it.
  readonly opened: CreateBackfillLeaseArgs["storage"] & Pick<Storage, "fence">;
  // The fingerprint of what the backfill walks, `null` when the code marks nothing.
  readonly walked: string | null;
  // Told what a failed start has to close, before what it opened earlier.
  readonly closing: (close: () => Promise<void>) => void;
  // Whether the app only reads, which walks nothing.
  readonly readOnly: boolean;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface TakeBackfillLeaseFunction {
  (args: TakeBackfillLeaseArgs): Promise<CreatePersonalDataBackfillArgs["lease"] | null>;
}

// The walk's lease is taken first, on a tenant open to writes, so a walk of other code that
// read none running records no set sealed after this start reads the stored marks: what it
// checks a retired type against holds while the lease does.
export const takeBackfillLease: TakeBackfillLeaseFunction = async ({
  opened: adapted,
  walked,
  closing,
  readOnly,
  clock,
  logger,
}) => {
  const backfillLease =
    walked === null
      ? null
      : createBackfillLease({ storage: adapted, marks: walked, clock, logger });
  if (!readOnly && backfillLease !== null && (await adapted.fence.read()).state === "open") {
    // A take that lost its race, as to a walk of other marks removing the lease as stale, takes
    // it again: the start goes on once it holds it, or another instance of these marks does.
    for (;;) {
      if (await backfillLease.take(clock.now().getTime())) break;
      if (backfillLease.heldElsewhereUntil() !== Number.NEGATIVE_INFINITY) break;
    }
    // A start refused after it gives it back, before the storage closes.
    closing(() => backfillLease.release());
  }
  return backfillLease;
};

export interface CreateBackfillArgs {
  // The fingerprint of what the backfill walks, its lease, and that of what the answers mark:
  // `null` each when the code marks nothing.
  readonly walked: string | null;
  readonly backfillLease: CreatePersonalDataBackfillArgs["lease"] | null;
  readonly marks: string | null;
  readonly reconciliation: Pick<ForgetLedgerSettling, "settle"> | undefined;
  readonly endedTold: CreatePersonalDataBackfillArgs["endedTold"];
  readonly settledScrubs: Pick<SettledScrubs, "sealed">;
  readonly categories: PersonalCategories;
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly storage: AppStorage;
  readonly written: GuardedStorage;
  readonly wrapping: PersonalKeyWrapping;
  readonly recordsActivity: boolean;
  readonly retentionDue: RetentionDueFunction;
  readonly placing: CreatePersonalDataBackfillArgs["placing"];
  readonly walkEnded: CreatePersonalDataBackfillArgs["walkEnded"];
  readonly config: ResolvedConfig;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface CreateBackfillFunction {
  (args: CreateBackfillArgs): PersonalDataBackfill | undefined;
}

export const createBackfill: CreateBackfillFunction = ({
  walked,
  backfillLease,
  marks,
  reconciliation,
  settledScrubs,
  endedTold,
  categories,
  aggregates,
  processes: processDefinitions,
  storage,
  written,
  wrapping,
  recordsActivity,
  retentionDue,
  placing,
  walkEnded,
  config,
  clock,
  logger,
  errorText,
  tracer: appTracer,
}) =>
  walked === null || marks === null || backfillLease === null
    ? undefined
    : createPersonalDataBackfill({
        tracer: appTracer,
        storage: written,
        reading: storage.eventStore,
        atRest: storage.atRest,
        aggregates,
        processes: processDefinitions,
        wrapping,
        marks: walked,
        lease: backfillLease,
        answerMarks: marks,
        batchSize: config.runtime.dispatcher.batchSize,
        recordsActivity,
        clock,
        logger,
        errorText,
        sealedForGood: () => settledScrubs.sealed(),
        categories,
        retentionDue,
        placing,
        walkEnded,
        endedTold,
        ...(reconciliation === undefined
          ? {}
          : {
              settle: (after) => reconciliation.settle(clock.now(), after),
            }),
      });
