import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CommittedCopies } from "../personal-data/committed-copies.ts";
import type { ReadModelDatabases } from "../read-model/read-model-databases.ts";
import type { StrandedReadModels } from "../read-model/stranded-read-models.ts";
import { GENERATION_INTERVAL_MS } from "../shared/restores.ts";
import type { FenceWatch, FreezeKeeper } from "../tenant-fences.ts";
import type { PendingWriters } from "./recipient-declarations.ts";
import type { RestoreSettlement } from "./restore-settlement.ts";
import type { Thaw } from "./thaw.ts";
import type { Unprojected } from "./unprojected.ts";

export interface CreateRestoreLookoutArgs {
  readonly freezeKeeper: FreezeKeeper;
  readonly fences: FenceWatch;
  readonly thaw: Pick<Thaw, "settle">;
  readonly pendingWriters: Pick<PendingWriters, "settlePending">;
  readonly copies: CommittedCopies | null;
  readonly restoring: Pick<RestoreSettlement, "look">;
  readonly unprojected: Pick<Unprojected, "known">;
  // Runs the projections until every read model reflects the events stored.
  readonly projected: () => Promise<void>;
  readonly readModelDatabases: ReadModelDatabases;
  readonly stranded: Pick<StrandedReadModels, "keep">;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface CreateRestoreLookoutFunction {
  // Starts the watch, and resolves to what stops it.
  (args: CreateRestoreLookoutArgs): () => () => void;
}

export const createRestoreLookout: CreateRestoreLookoutFunction = ({
  freezeKeeper,
  fences,
  thaw: { settle: settleDeferred },
  pendingWriters: { settlePending },
  copies,
  restoring,
  unprojected,
  projected,
  readModelDatabases,
  stranded,
  clock,
  logger,
}) => {
  // An instance that runs no worker still watches for a restore, and reconciles the ledger at
  // once when it finds one, since no pass of its own would.
  const watchForRestores = (): (() => void) => {
    let cancel: () => void = () => undefined;
    // A look under way when the watch stops arms no other.
    let stopped = false;
    const next = (): void => {
      if (stopped) return;
      cancel = clock.after(GENERATION_INTERVAL_MS, async () => {
        try {
          // It waits while the tenant is frozen, as a worker does, and once it thaws does first
          // what the start left for then.
          await freezeKeeper.keep();
          await fences.check();
          if (!fences.frozen()) {
            await settleDeferred();
            await stranded.keep(clock.now());
            await settlePending();
            await copies?.retry();
            // Caught up whatever it committed, so the pass that ends it settles the restore.
            // So is what a projection that failed left the start without.
            if ((await restoring.look()) || unprojected.known()) await projected();
            await readModelDatabases.check();
          }
        } catch (error) {
          logger.error("the watch for a restore failed; it looks again later", { error });
        } finally {
          next();
        }
      });
    };
    next();
    return () => {
      stopped = true;
      cancel();
    };
  };
  return watchForRestores;
};
