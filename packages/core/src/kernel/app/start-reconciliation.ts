import type { Clock } from "../../contracts/clock.ts";
import { ConfigurationError, ForgetLedgerUnreconciledError } from "../../contracts/errors.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import {
  FORGET_LEDGER_RESTORED,
  type ForgetLedgerReconciliation,
  type ReconciliationFailed,
} from "../personal-data/reconciliation.ts";
import type { ReadModelDatabases } from "../read-model/read-model-databases.ts";
import type { ScheduledCommandWorker } from "../scheduler/worker.ts";
import type { RestoreWatch } from "../shared/restores.ts";
import type { RestoreSettlement } from "./restore-settlement.ts";
import type { Thaw } from "./thaw.ts";
import type { Unprojected } from "./unprojected.ts";

export interface ReconcileAtStartArgs {
  readonly frozenAtStart: boolean;
  readonly thaw: Pick<Thaw, "defer" | "deferNext">;
  readonly restores: RestoreWatch;
  readonly restoring: Pick<RestoreSettlement, "declareUndone" | "learnt" | "reconciled">;
  readonly unprojected: Pick<Unprojected, "settle">;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly checkUnreadAgain: () => Promise<void>;
  readonly written: Pick<GuardedStorage, "checkpointStore">;
  readonly readModelDatabases: ReadModelDatabases;
  // Tells the worker of a restore: resolves to whether it had not handled it already.
  readonly restarted: ScheduledCommandWorker["restored"];
  // Runs the projections until every read model reflects the events stored.
  readonly projected: () => Promise<void>;
  readonly clock: Clock;
}

export interface ReconcileAtStartFunction {
  (args: ReconcileAtStartArgs): Promise<void>;
}

export const reconcileAtStart: ReconcileAtStartFunction = async ({
  frozenAtStart,
  thaw,
  restores,
  restoring,
  unprojected,
  reconciliation,
  checkUnreadAgain,
  written,
  readModelDatabases,
  restarted,
  projected,
  clock,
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
  // A restore whose reconciliation failed is taken as found once it is kept for the next start, which
  // learns of it from `FORGET_LEDGER_RESTORED` alone and reconciles it again without counting it
  // twice. Not kept, it is left for that start to find.
  const settleKept = async (): Promise<boolean> => {
    const kept = await written.checkpointStore.get(FORGET_LEDGER_RESTORED).catch(() => 0);
    if (kept > 0) await restores.settled();
    return kept > 0;
  };
  // A frozen tenant compares its database with the ledger once it thaws, as a start does.
  if (frozenAtStart) {
    // Run before a pass of the dispatcher, which then projects what it committed again.
    thaw.defer(async () => {
      await checkUnreadAgain();
      await startRestores();
      const unsettled = (await written.checkpointStore.get(FORGET_LEDGER_RESTORED)) > 0;
      if (unsettled && !foundAtStart) await reconciliation?.restored(false);
      const result = await reconciliation?.reconcile(clock.now());
      // What a start that died before the freeze left unprojected, for the pass or the watch.
      await unprojected.settle();
      // One neither reconciled nor kept is looked for again before the next pass.
      if (typeof result !== "object" || !foundAtStart) await restores.settled();
      else if (!(await settleKept())) throw result.failed;
      // A step of its own, right after this one, so a declaration that fails is made again
      // alone.
      thaw.deferNext(async () => {
        await declareUndone();
      });
    });
  } else await startRestores();
  // Before the app serves anything: a backup restored brings back persons forgotten since, and
  // the read models that show them hear of it by the time the start resolves. The start waits
  // for the ledger however long it takes, and fails with it.
  if (reconciliation !== undefined && !frozenAtStart) {
    const unsettled = (await written.checkpointStore.get(FORGET_LEDGER_RESTORED)) > 0;
    if (unsettled && !foundAtStart) await reconciliation.restored(false);
    let forgotten = 0;
    const taken = async (result: number | ReconciliationFailed): Promise<void> => {
      if (typeof result === "number") {
        forgotten += result;
        return;
      }
      await settleKept();
      // A store the configuration cannot open as it stands, which no retry opens.
      if (result.failed instanceof ConfigurationError) throw result.failed;
      throw new ForgetLedgerUnreconciledError(result.failed);
    };
    await taken(await reconciliation.reconcile(clock.now()));
    await checkUnreadAgain();
    // The ledger held a committed entry the database lacks, or one written where the database
    // had gone further than it stands: a restore, whatever the mark said.
    await taken(await declareUndone());
    // Another found meanwhile.
    if (reconciliation.behindRestore()) await taken(await reconciliation.reconcile(clock.now()));
    // What a start that died, or another instance starting beside this one, committed again may be
    // projected by none yet: this one finds nothing left to forget, and projects it all the same.
    if ((await unprojected.settle()) || forgotten > 0) await projected();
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
