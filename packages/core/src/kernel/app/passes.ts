import type { Clock } from "../../contracts/clock.ts";
import type { CreateDispatcherArgs } from "../dispatch/dispatcher.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { CommittedCopies } from "../personal-data/committed-copies.ts";
import type { FileEncryptions } from "../personal-data/file-encryption.ts";
import type { ForgetLedgerReconciliation } from "../personal-data/reconciliation.ts";
import type { ReadModelDatabases } from "../read-model/read-model-databases.ts";
import type { StrandedReadModels } from "../read-model/stranded-read-models.ts";
import type { FenceWatch, FreezeKeeper } from "../tenant-fences.ts";
import type { PendingWriters } from "./recipient-declarations.ts";
import type { RestoreSettlement } from "./restore-settlement.ts";
import type { Thaw } from "./thaw.ts";
import type { Unprojected } from "./unprojected.ts";

export interface CreatePassesArgs {
  // Whether the tenant was forgotten elsewhere, once the check exists.
  readonly tenantCheck: () => Promise<void>;
  readonly freezeKeeper: FreezeKeeper;
  readonly fences: FenceWatch;
  readonly thaw: Pick<Thaw, "settle">;
  readonly pendingWriters: Pick<PendingWriters, "settlePending">;
  readonly fileEncryptions: FileEncryptions;
  readonly copies: CommittedCopies | null;
  readonly restoring: Pick<RestoreSettlement, "look" | "unreconciled" | "learnt" | "reconciled">;
  readonly unprojected: Pick<Unprojected, "known" | "settle">;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly readModelDatabases: ReadModelDatabases;
  readonly stranded: Pick<StrandedReadModels, "keep" | "startOver">;
  readonly written: Pick<GuardedStorage, "eventStore">;
  readonly subscribers: CreateDispatcherArgs["subscribers"];
  readonly positionOf: (subscriber: string) => Promise<number>;
  readonly clock: Clock;
}

export interface CreatePassesFunction {
  (args: CreatePassesArgs): Required<Pick<CreateDispatcherArgs, "beforePass" | "afterPass">>;
}

export const createPasses: CreatePassesFunction = ({
  tenantCheck,
  freezeKeeper,
  fences,
  thaw: { settle: settleDeferred },
  pendingWriters: { settlePending },
  fileEncryptions,
  copies,
  restoring,
  unprojected,
  reconciliation,
  readModelDatabases,
  stranded,
  written,
  subscribers,
  positionOf,
  clock,
}) => {
  return {
    // Nothing is delivered on a restored database before whom it brought back is forgotten again:
    // the pass then delivers that forgetting to the read models.
    beforePass: async () => {
      await tenantCheck();
      await freezeKeeper.keep();
      await fences.check();
      if (fences.frozen()) {
        stranded.startOver();
        return;
      }
      await settleDeferred();
      await stranded.keep(clock.now());
      await settlePending();
      await fileEncryptions.settle();
      await copies?.retry();
      await restoring.look();
      // A read model's database restored apart from the stream is projected back before it serves.
      await readModelDatabases.check();
    },
    // A restore settles once the ledger is reconciled with it, and read through, and every read
    // model delivered what that committed.
    afterPass: async () => {
      if (unprojected.known()) await unprojected.settle();
      if (!restoring.unreconciled() || reconciliation === undefined) return;
      // Due again until it read the ledger through after the restore, an entry it left for being
      // young included.
      if (reconciliation.nextDueAt() !== null) return;
      const through = restoring.learnt();
      const head = await written.eventStore.lastPosition();
      for (const { name, kind } of subscribers) {
        // One backing off, or behind what was committed since the pass began, has not.
        if (kind === "projection" && (await positionOf(name)) < head) return;
      }
      restoring.reconciled(through);
    },
  };
};
