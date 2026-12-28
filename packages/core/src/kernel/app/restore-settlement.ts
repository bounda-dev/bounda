import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  ForgetLedgerUnavailableError,
  ReadModelRestoringError,
  RestoreUnreconciledError,
} from "../../contracts/errors.ts";
import type { BoundaApp, RestoreDeclaration } from "../app.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { CommittedCopies } from "../personal-data/committed-copies.ts";
import type {
  ForgetLedgerReconciliation,
  ReconciliationFailed,
} from "../personal-data/reconciliation.ts";
import type { ReadModelDatabases } from "../read-model/read-model-databases.ts";
import type { ScheduledCommandWorker } from "../scheduler/worker.ts";
import { GENERATION_INTERVAL_MS, type Restored, type RestoreWatch } from "../shared/restores.ts";
import type { ReadStands, WorkByHand, WorkVouch, WorkWaits } from "../shared/work-vouch.ts";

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
  // Takes into the database a copy left what a reconciliation goes by: the key it is read with,
  // and what was accepted of the personal data declaration since.
  readonly takeIn: () => Promise<void>;
  readonly clock: Clock;
}

// Run after a read, before what it read is handed out: rejects to refuse it.
export interface ReadCheck {
  (): Promise<void>;
}

export interface RestoreVouch {
  // Before a read of the read models named, or of the stream alone: rejects to refuse it, and
  // resolves the check that holds what it reads to what this instance knew of the database then.
  before(...names: readonly string[]): Promise<ReadCheck>;
}

// What this instance does about a database restored under it, and whether what it reads meanwhile
// can be handed out.
export interface RestoreSettlement extends WorkWaits, WorkByHand {
  readonly vouch: RestoreVouch & WorkVouch;
  // A pass's look: checks for a restore and handles one found, or, while one waits for the ledger,
  // tries it again, at most once every `GENERATION_INTERVAL_MS`. Resolves whether it did either.
  look(): Promise<boolean>;
  // When a pass tries the ledger again; `null` while no restore waits for it.
  retryAt(): Date | null;
  // The restore found and not handled yet, whoever's check found it.
  outstanding(): Restored | null;
  // Told of a restore as soon as it is found, before it is handled.
  found(restore: Restored): void;
  // Resolves to how many persons the reconciliation it ran forgot again.
  restart(found: Restored): Promise<number>;
  readonly declare: BoundaApp["restored"];
  // Resolves to how many persons the ledger, read again from the start, forgot, or why it could not
  // be read.
  declareUndone(): Promise<number | ReconciliationFailed>;
  reconcileFirst(): Promise<void>;
  // Called only in an app with a ledger.
  settle(): Promise<void>;
  // Whether a restore this instance found waits for the forget ledger to be reconciled with it.
  unreconciled(): boolean;
  // Told of a restore as the worker handles it.
  restored(restore: Restored): void;
  // How many restores this instance learnt of.
  learnt(): number;
  // Settles the restores up to `through`, unless one learnt of since or not reconciled is left.
  reconciled(through: number): void;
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
  takeIn,
  clock,
}) => {
  // A restore this instance found, until the forget ledger is reconciled with it: an app with a
  // ledger hands out nothing it reads meanwhile.
  let unreconciled: { readonly cause?: unknown } | null = null;
  let settling: Promise<unknown> | null = null;
  let restoresLearnt = 0;
  let outstanding: Restored | null = null;
  // When a pass, a read or a command last tried the ledger for a restore.
  let triedAt = Number.NEGATIVE_INFINITY;
  // How many restores each pass under way knew of when it began.
  const passes = new Set<{ readonly learnt: number }>();

  const behind = (): boolean =>
    ledger !== null && (outstanding !== null || reconciliation?.behindRestore() === true);

  const learn = (): void => {
    unreconciled = {};
    restoresLearnt += 1;
  };

  const reconciledThrough = (through: number): void => {
    if (through === restoresLearnt && !behind()) unreconciled = null;
  };

  const reconcile = async (): Promise<number | ReconciliationFailed | undefined> => {
    triedAt = clock.now().getTime();
    return reconciliation?.reconcile(clock.now());
  };

  const finishFound = async (): Promise<number> => {
    // Without a ledger, the disclosures the copy lost are gone: every recipient may hold what
    // existed up to now, and is told as such.
    if (ledger === null) {
      await written.recipients.presumeThrough(await written.eventStore.lastPosition());
    }
    const forgotten = await reconcile();
    await restores.settled();
    return typeof forgotten === "number" ? forgotten : 0;
  };
  // A restore found outside a worker's pass: the jobs start over and the ledger is reconciled
  // at once, unless this instance's worker handled it already. Resolves how many it forgot. It
  // reads the worker, built after the dispatcher, only when called: no pass runs before.
  const restartFound = async (found: Restored): Promise<number> => {
    if (!(await restarted(found))) return 0;
    return finishFound();
  };
  const look = async (): Promise<boolean> => {
    await restores.check(clock.now());
    if (outstanding !== null) {
      await restartFound(outstanding);
      return true;
    }
    if (!behind() || clock.now().getTime() - triedAt < GENERATION_INTERVAL_MS) return false;
    await reconcile();
    return true;
  };
  // Committed entries the ledger holds and the database lost, which a reconciliation applied
  // again while no restore was known: the database went back unseen, a restore counted once.
  // An intention whose commit never came is applied again as asked, and is no restore.
  const declareUndone = async (): Promise<number | ReconciliationFailed> => {
    if (reconciliation === undefined) return 0;
    const undone = reconciliation.undone();
    if (undone === 0) return 0;
    const declared = await restores.declare({ reconciled: true, past: reconciliation.past() });
    // Before the jobs start over: a restart takes what is not declared yet for what no restore told.
    reconciliation.declared(undone);
    // Found with another nobody handled yet, it is handled as one with it, as any other.
    if (outstanding !== null) {
      await restarted(outstanding, { reconciled: outstanding === declared });
    }
    const result = (await reconcile()) ?? 0;
    await restores.settled();
    return result;
  };
  // What the reconciliation applies of the ledger, and the restore that tells, comes before what
  // is applied by hand, which would leave it nothing to apply: a look as a pass makes.
  const reconcileFirst = async (): Promise<void> => {
    if (reconciliation === undefined) return;
    await copies?.retry();
    await restores.check(clock.now());
    if (outstanding !== null) await restartFound(outstanding);
    for (const run of [() => reconciliation.reconcile(clock.now()), declareUndone]) {
      const result = await run();
      if (typeof result !== "number") {
        throw new ForgetLedgerUnavailableError(result.failed, "by hand");
      }
    }
  };
  // A restore is settled once the ledger is reconciled with it and the read models projected
  // what that committed again; what was read before then is refused.
  const settleRestore = async (): Promise<void> => {
    const through = restoresLearnt;
    // Called only in an app with a ledger.
    const result = (await reconcile()) as number | ReconciliationFailed;
    if (typeof result === "number") {
      await projected();
      reconciledThrough(through);
    } else unreconciled = { cause: result.failed };
  };
  // What a read hands out is vouched for: a read model of a database not back where it stood is
  // refused, and an app with a ledger checks after every read, the newest event seen included,
  // that the database did not go back meanwhile and that the ledger is reconciled with any
  // restore found. The check holds the read to what this instance knew as it started: a restore
  // it learnt of, or a read model's database it found not back where it stood, while the read ran
  // may be what the read read, though settled by the check.
  const vouchBefore = async (...names: readonly string[]): Promise<ReadCheck> => {
    for (const name of names) await readModelDatabases.vouch(name);
    // Reading while a restore waits for the ledger is reading the copy.
    const restoresAt = unreconciled === null ? restoresLearnt : null;
    const setbacksAt = names.map((name) => readModelDatabases.setbacks(name));
    return async () => {
      if (ledger === null) return;
      await restores.check(clock.now());
      // Finding it marks it unreconciled, as every restore this instance learns of.
      if (outstanding !== null) await restartFound(outstanding);
      if (unreconciled !== null) {
        settling ??= settleRestore().finally(() => {
          settling = null;
        });
        await settling;
        throw new RestoreUnreconciledError(unreconciled?.cause);
      }
      if (restoresAt !== restoresLearnt) throw new RestoreUnreconciledError();
      for (const [index, name] of names.entries()) {
        await readModelDatabases.vouch(name, { fresh: true });
        if (readModelDatabases.setbacks(name) !== setbacksAt[index]) {
          throw new ReadModelRestoringError(name);
        }
      }
    };
  };
  // The ledger alone: a command reads no read model, and handling the restore whole, as projecting,
  // would wait for the pass that may be waiting for the command. The next pass or look handles it.
  // Commands that meet the restore together wait for one.
  let catchingUp: Promise<void> | null = null;
  const ledgerBehind = (): boolean => reconciliation?.behindRestore() === true;
  const reconcileFound = async (): Promise<void> => {
    // Again when another restore was found while it ran.
    while (ledgerBehind()) {
      await takeIn();
      const result = await reconcile();
      if (typeof result === "object") throw new RestoreUnreconciledError(result.failed);
    }
  };
  const commandReads = (): ReadStands => {
    const learntAt = ledgerBehind() ? null : restoresLearnt;
    return async () => {
      if (ledger === null) return true;
      await restores.verify(clock.now());
      if (ledgerBehind()) {
        catchingUp ??= reconcileFound().finally(() => {
          catchingUp = null;
        });
        await catchingUp;
      }
      return learntAt === restoresLearnt;
    };
  };
  const vouchWork = async (): Promise<void> => {
    if (ledger === null) return;
    await restores.verify(clock.now());
    if (behind() || [...passes].some(({ learnt }) => learnt !== restoresLearnt)) {
      throw new RestoreUnreconciledError(unreconciled?.cause);
    }
  };
  return {
    vouch: { before: vouchBefore, command: commandReads, work: vouchWork },
    behind,
    ready: async () => {
      await commandReads()();
      if (outstanding !== null) await restartFound(outstanding);
    },
    during: async (pass) => {
      const under = { learnt: restoresLearnt };
      passes.add(under);
      try {
        return await pass();
      } finally {
        passes.delete(under);
      }
    },
    look,
    retryAt: () => {
      if (!behind()) return null;
      const now = clock.now().getTime();
      return new Date(outstanding === null ? Math.max(now, triedAt + GENERATION_INTERVAL_MS) : now);
    },
    outstanding: () => outstanding,
    found: (restore) => {
      // Two found before either was handled are handled as one, by whichever clears the holds.
      outstanding = outstanding === null ? restore : { first: outstanding.first || restore.first };
      reconciliation?.outdated();
      learn();
    },
    restart: restartFound,
    declare: async ({ again = false } = {}): Promise<RestoreDeclaration> => {
      const declared = await restores.declare({ again });
      // Counted nothing: the restore it would declare was handled already.
      if (declared.counted) {
        // As one with any found before it: handled apart, it would start the jobs over twice. None is
        // left once a pass or another call took it, which may have failed after: waited for, then
        // finished.
        if (outstanding !== null) await restartFound(outstanding);
        else {
          await restarted(null);
          await finishFound();
        }
        // Settled before it resolves, as no read is under way that the restore could have fed.
        if (ledger !== null) await settleRestore();
      }
      return { counted: declared.counted };
    },
    declareUndone,
    reconcileFirst,
    settle: settleRestore,
    unreconciled: () => unreconciled !== null,
    restored: (restore) => {
      if (outstanding === restore) outstanding = null;
      learn();
    },
    learnt: () => restoresLearnt,
    reconciled: reconciledThrough,
  };
};
