import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ForgetLedgerUnavailableError, RestoreUnreconciledError } from "../../contracts/errors.ts";
import type { BoundaApp, RestoreDeclaration } from "../app.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { CommittedCopies } from "../personal-data/committed-copies.ts";
import type { ForgetLedgerReconciliation } from "../personal-data/reconciliation.ts";
import type { ReadModelDatabases } from "../read-model/read-model-databases.ts";
import type { ScheduledCommandWorker } from "../scheduler/worker.ts";
import type { Restored, RestoreWatch } from "../shared/restores.ts";

export interface CreateRestoreSettlementArgs {
  readonly restores: RestoreWatch;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly copies: CommittedCopies | null;
  readonly written: Pick<GuardedStorage, "recipients" | "eventStore">;
  readonly ledger: ForgetLedger | null;
  readonly readModelDatabases: ReadModelDatabases;
  // Tells the worker of a restore: resolves to whether it had not handled it already.
  readonly restarted: ScheduledCommandWorker["restored"];
  // Runs the projections until every read model reflects the events stored.
  readonly projected: () => Promise<void>;
  readonly clock: Clock;
}

export interface RestoreVouch {
  before(...names: readonly string[]): Promise<void>;
  after(...names: readonly string[]): Promise<void>;
}

// What this instance does about a database restored under it, and whether what it reads meanwhile
// can be handed out.
export interface RestoreSettlement {
  readonly vouch: RestoreVouch;
  // Resolves to how many persons the reconciliation it ran forgot again.
  restart(found: Restored): Promise<number>;
  readonly declare: BoundaApp["restored"];
  declareUndone(): Promise<void>;
  reconcileFirst(): Promise<void>;
  // Called only in an app with a ledger.
  settle(): Promise<void>;
  // Whether a restore this instance found waits for the forget ledger to be reconciled with it.
  unreconciled(): boolean;
  restored(): void;
  reconciled(): void;
}

export interface CreateRestoreSettlementFunction {
  (args: CreateRestoreSettlementArgs): RestoreSettlement;
}

export const createRestoreSettlement: CreateRestoreSettlementFunction = ({
  restores,
  reconciliation,
  copies,
  written,
  ledger,
  readModelDatabases,
  restarted,
  projected,
  clock,
}) => {
  // A restore found outside a worker's pass: the jobs start over and the ledger is reconciled
  // at once, unless this instance's worker handled it already. Resolves how many it forgot. It
  // reads the worker, built after the dispatcher, only when called: no pass runs before.
  const restartFound = async (found: Restored): Promise<number> => {
    if (!(await restarted(found))) return 0;
    // Without a ledger, the disclosures the copy lost are gone: every recipient may hold what
    // existed up to now, and is told as such.
    if (ledger === null) {
      await written.recipients.presumeThrough(await written.eventStore.lastPosition());
    }
    const forgotten = await reconciliation?.reconcile(clock.now());
    await restores.settled();
    return typeof forgotten === "number" ? forgotten : 0;
  };
  // Committed entries the ledger holds and the database lost, which a reconciliation applied
  // again while no restore was known: the database went back unseen, a restore counted once.
  // An intention whose commit never came is applied again as asked, and is no restore.
  const declareUndone = async (): Promise<void> => {
    if (reconciliation === undefined) return;
    const undone = reconciliation.undone();
    if (undone === 0) return;
    await restarted(await restores.declare({ reconciled: true, past: reconciliation.past() }), {
      reconciled: true,
    });
    reconciliation.declared(undone);
    await restores.settled();
  };
  // What the reconciliation applies of the ledger, and the restore that tells, comes before what
  // is applied by hand, which would leave it nothing to apply: a look as a pass makes.
  const reconcileFirst = async (): Promise<void> => {
    if (reconciliation === undefined) return;
    await copies?.retry();
    const found = await restores.check(clock.now());
    if (found !== null) await restartFound(found);
    const result = await reconciliation.reconcile(clock.now());
    if (typeof result !== "number") {
      throw new ForgetLedgerUnavailableError(result.failed, "by hand");
    }
    await declareUndone();
  };
  // A restore this instance found, until the forget ledger is reconciled with it: an app with a
  // ledger hands out nothing it reads meanwhile.
  let unreconciled: { readonly cause?: unknown } | null = null;
  let settling: Promise<unknown> | null = null;
  // What a read hands out is vouched for: a read model of a database not back where it stood is
  // refused, and an app with a ledger checks after every read, the newest event seen included,
  // that the database did not go back meanwhile and that the ledger is reconciled with any
  // restore found.
  const vouchBefore = async (...names: readonly string[]): Promise<void> => {
    for (const name of names) await readModelDatabases.vouch(name);
  };
  // A restore is settled once the ledger is reconciled with it and the read models projected
  // what that committed again; what was read before then is refused.
  const settleRestore = async (): Promise<void> => {
    // Called only in an app with a ledger.
    const result = await (reconciliation as ForgetLedgerReconciliation).reconcile(clock.now());
    if (typeof result === "number") {
      await projected();
      unreconciled = null;
    } else unreconciled = { cause: result.failed };
  };
  const vouchAfter = async (...names: readonly string[]): Promise<void> => {
    if (ledger === null) return;
    const found = await restores.check(clock.now());
    // Finding it marks it unreconciled, as every restore this instance learns of.
    if (found !== null) await restartFound(found);
    if (unreconciled !== null) {
      settling ??= settleRestore().finally(() => {
        settling = null;
      });
      await settling;
      throw new RestoreUnreconciledError(unreconciled?.cause);
    }
    for (const name of names) await readModelDatabases.vouch(name, { fresh: true });
  };
  return {
    vouch: { before: vouchBefore, after: vouchAfter },
    restart: restartFound,
    declare: async ({ again = false } = {}): Promise<RestoreDeclaration> => {
      const declared = await restores.declare({ again });
      // Counted nothing: the restore it would declare was handled already.
      if (declared.counted) {
        await restartFound(declared);
        // Settled before it resolves, as no read is under way that the restore could have fed.
        if (ledger !== null) await settleRestore();
      }
      return { counted: declared.counted };
    },
    declareUndone,
    reconcileFirst,
    settle: settleRestore,
    unreconciled: () => unreconciled !== null,
    restored: () => {
      unreconciled = {};
    },
    reconciled: () => {
      unreconciled = null;
    },
  };
};
