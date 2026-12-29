import type { Storage } from "../../adapter/adapter.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { SubscriberKind } from "../dispatch/delivery.ts";

// The checkpoint row that keeps the position of the newest event a reconciliation committed again,
// until every read model projected it: `0`, or no row, when none waits.
export const RECONCILED_UNPROJECTED = "forget-ledger:unprojected";

export interface Unprojected {
  // The storage a reconciliation commits through. The row moves in the transaction that commits the
  // event: whatever stops after it, the next start knows, and so does one that finds the event
  // committed by another instance.
  over<S extends Pick<Storage, "transact">>(storage: S): S;
  // Whether this instance knows of an event its read models may not have projected.
  known(): boolean;
  // Clears the row once every read model projected what it tells, and resolves whether one has not.
  settle(): Promise<boolean>;
}

export interface CreateUnprojectedArgs {
  readonly checkpoints: Pick<CheckpointStore, "get" | "compareAndSet">;
  readonly subscribers: () => readonly { readonly name: string; readonly kind: SubscriberKind }[];
  readonly positionOf: (subscriber: string) => Promise<number>;
}

export interface CreateUnprojectedFunction {
  (args: CreateUnprojectedArgs): Unprojected;
}

export const createUnprojected: CreateUnprojectedFunction = ({
  checkpoints,
  subscribers,
  positionOf,
}) => {
  let known = false;
  return {
    over: (storage) => ({
      ...storage,
      transact: async (work) => {
        let appended = false;
        const result = await storage.transact((transaction) =>
          work({
            ...transaction,
            eventStore: {
              ...transaction.eventStore,
              append: async (args) => {
                const added = await transaction.eventStore.append(args);
                const position = added.events.at(-1)?.position ?? 0;
                const { checkpointStore } = transaction;
                if ((await checkpointStore.get(RECONCILED_UNPROJECTED)) < position) {
                  await checkpointStore.set(RECONCILED_UNPROJECTED, position);
                }
                appended = true;
                return added;
              },
            },
          }),
        );
        known ||= appended;
        return result;
      },
    }),
    known: () => known,
    settle: async () => {
      // Read before the read models: an event committed meanwhile moves it, and is not cleared.
      const through = await checkpoints.get(RECONCILED_UNPROJECTED);
      known = through > 0;
      if (!known) return false;
      for (const { name, kind } of subscribers()) {
        if (kind !== "projection") continue;
        // One whose database cannot say may hold what the event takes away.
        if ((await positionOf(name).catch(() => 0)) < through) return true;
      }
      known = !(await checkpoints.compareAndSet(RECONCILED_UNPROJECTED, through, 0));
      return known;
    },
  };
};
