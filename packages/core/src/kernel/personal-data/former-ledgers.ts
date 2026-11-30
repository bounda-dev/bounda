import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { type ForgetLedgerSource, physicalStoreOf, storeOf } from "./forget-ledger.ts";
import type { FormerLedger, FormerLedgersOpened } from "./reconciliation.ts";

export interface FormerLedgers {
  // The former stores opened so far, the same objects every call; each that is not yet opens now,
  // and one that fails is tried again at the next call. None once closed.
  opened(): Promise<FormerLedgersOpened>;
  close(): Promise<void>;
}

export interface CreateFormerLedgersArgs {
  readonly sources: readonly ForgetLedgerSource[];
  // The store of the ledger in force, as `physicalStoreOf` tells it, `null` for none.
  readonly named: unknown;
  readonly open: (source: ForgetLedgerSource) => Promise<ForgetLedger>;
  // What the reconciliation reads of a store opened.
  readonly former: (ledger: ForgetLedger) => FormerLedger;
}

export interface CreateFormerLedgersFunction {
  (args: CreateFormerLedgersArgs): FormerLedgers;
}

// A store named twice, or the ledger in force named again under another definition, is read once,
// as the walks read it: the first source that opens it keeps it.
export const createFormerLedgers: CreateFormerLedgersFunction = ({
  sources,
  named,
  open,
  former,
}) => {
  const stores = new Set<unknown>([named]);
  const pending = new Set(sources);
  const ledgers: FormerLedger[] = [];
  const raw: ForgetLedger[] = [];
  let closed = false;
  // One opening at a time, so two calls never open a source twice.
  let opening: Promise<unknown> = Promise.resolve();
  const openPending = async (): Promise<FormerLedgersOpened> => {
    let failure: { readonly error: unknown } | null = null;
    for (const source of sources) {
      if (closed) break;
      if (!pending.has(source)) continue;
      if (stores.has(storeOf(source))) continue;
      let ledger: ForgetLedger;
      try {
        ledger = await open(source);
      } catch (error) {
        failure ??= { error };
        continue;
      }
      pending.delete(source);
      const store = physicalStoreOf(ledger, source);
      // Closed with the rest, so a close that fails is told.
      raw.push(ledger);
      if (stores.has(store) || closed) continue;
      stores.add(storeOf(source));
      stores.add(store);
      ledgers.push(former(ledger));
    }
    return { ledgers: [...ledgers], failure };
  };
  return {
    opened: () => {
      const next = opening.then(openPending);
      opening = next.catch(() => undefined);
      return next;
    },
    close: async () => {
      closed = true;
      await opening;
      ledgers.length = 0;
      const errors: unknown[] = [];
      for (const ledger of raw.splice(0)) {
        await ledger.close?.().catch((error: unknown) => errors.push(error));
      }
      if (errors.length > 0) throw errors[0];
    },
  };
};
