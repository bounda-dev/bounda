import type { Storage } from "../../adapter/adapter.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import {
  type CreateBackfillLeaseArgs,
  type CreatePersonalDataBackfillArgs,
  createBackfillLease,
} from "../personal-data/backfill.ts";

export interface TakeBackfillLeaseArgs {
  // The database as the adapter opened it.
  readonly opened: CreateBackfillLeaseArgs["storage"] & Pick<Storage, "fence">;
  // The fingerprint of what the backfill walks, `null` when the code marks nothing.
  readonly walked: string | null;
  // Told what a failed start has to close, before what it opened earlier.
  readonly closing: (close: () => Promise<void>) => void;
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
  clock,
  logger,
}) => {
  const backfillLease =
    walked === null
      ? null
      : createBackfillLease({ storage: adapted, marks: walked, clock, logger });
  if (backfillLease !== null && (await adapted.fence.read()).state === "open") {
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
