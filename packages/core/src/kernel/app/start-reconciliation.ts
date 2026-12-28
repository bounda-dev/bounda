import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError, ForgetLedgerUnreconciledError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import {
  FORGET_LEDGER_RESTORED,
  type ForgetLedgerReconciliation,
} from "../personal-data/reconciliation.ts";
import type { ReadModelDatabases } from "../read-model/read-model-databases.ts";
import type { ScheduledCommandWorker } from "../scheduler/worker.ts";
import type { RestoreWatch } from "../shared/restores.ts";
import type { RestoreSettlement } from "./restore-settlement.ts";
import type { Thaw } from "./thaw.ts";

export interface ReconcileAtStartArgs {
  readonly frozenAtStart: boolean;
  readonly thaw: Pick<Thaw, "defer" | "deferNext">;
  readonly restores: RestoreWatch;
  readonly restoring: Pick<RestoreSettlement, "declareUndone" | "learnt" | "reconciled">;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly checkUnreadAgain: () => Promise<void>;
  readonly written: Pick<GuardedStorage, "checkpointStore">;
  readonly readModelDatabases: ReadModelDatabases;
  // Tells the worker of a restore: resolves to whether it had not handled it already.
  readonly restarted: ScheduledCommandWorker["restored"];
  // Runs the projections until every read model reflects the events stored.
  readonly projected: () => Promise<void>;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface ReconcileAtStartFunction {
  (args: ReconcileAtStartArgs): Promise<void>;
}

export const reconcileAtStart: ReconcileAtStartFunction = async ({
  frozenAtStart,
  thaw,
  restores,
  restoring,
  reconciliation,
  checkUnreadAgain,
  written,
  readModelDatabases,
  restarted,
  projected,
  clock,
  logger,
}) => {
  const { declareUndone } = restoring;
  // A copy restored while the app was stopped holds less than the forget ledger's mark: the
  // holds it brought back are cleared before anything runs, and the reconciliation below forgets
  // again whom it brought back.
  let foundAtStart = false;
  const startRestores = async (): Promise<void> => {
    const found = await restores.start();
    foundAtStart = found !== null;
    if (found !== null) await restarted(found);
  };
  // A frozen tenant compares its database with the ledger once it thaws, as a start does.
  if (frozenAtStart) {
    // Run before a pass of the dispatcher, which then projects what it committed again.
    thaw.defer(async () => {
      await checkUnreadAgain();
      await startRestores();
      const unsettled = (await written.checkpointStore.get(FORGET_LEDGER_RESTORED)) > 0;
      if (unsettled && !foundAtStart) await reconciliation?.restored(false);
      const thawed = await reconciliation?.reconcile(clock.now());
      if (unsettled && typeof thawed === "number") {
        await written.checkpointStore.remove(FORGET_LEDGER_RESTORED);
      }
      await restores.settled();
      // A step of its own, right after this one, so a declaration that fails is made again
      // alone.
      thaw.deferNext(declareUndone);
    });
  } else await startRestores();
  // Before the app serves anything: a backup restored brings back persons forgotten since, and
  // the read models that show them hear of it by the time the start resolves. The start waits
  // for the ledger however long it takes, and fails with it.
  if (reconciliation !== undefined && !frozenAtStart) {
    const unsettled = (await written.checkpointStore.get(FORGET_LEDGER_RESTORED)) > 0;
    if (unsettled && !foundAtStart) await reconciliation.restored(false);
    const forgotten = await reconciliation.reconcile(clock.now());
    if (typeof forgotten !== "number") {
      // A restore the start counted is taken as found, so the next start, which learns of it
      // from the row alone, reconciles it again without counting it twice.
      if (foundAtStart) {
        await written.checkpointStore.set(FORGET_LEDGER_RESTORED, 1).catch((error: unknown) => {
          logger.error("the restore the start found could not be kept for the next start", {
            error,
          });
        });
      }
      await restores.settled();
      // A store the configuration cannot open as it stands, which no retry opens.
      if (forgotten.failed instanceof ConfigurationError) throw forgotten.failed;
      throw new ForgetLedgerUnreconciledError(forgotten.failed);
    }
    if (unsettled) await written.checkpointStore.remove(FORGET_LEDGER_RESTORED);
    await checkUnreadAgain();
    // The ledger held a committed entry the database lacks, or one written where the database
    // had gone further than it stands: a restore, whatever the mark said.
    await declareUndone();
    if (forgotten > 0) await projected();
    restoring.reconciled(restoring.learnt());
  }
  // Nor before a read model whose database of its own was restored apart from the stream is back
  // where it stood, or projected again from the start when it holds what another stream wrote.
  // A frozen tenant's are compared all the same, and one not back serves nothing until the
  // tenant thaws and the passes, which check before each, catch it up.
  const served = await readModelDatabases.check();
  if (!frozenAtStart) {
    if (!served) {
      await projected();
      await readModelDatabases.check();
    }
    await restores.settled();
  }
};
