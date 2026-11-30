import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { TenantForgetting } from "../../adapter/storage/tenant-key-store.ts";
import type { Logger } from "../../contracts/logger.ts";
import { RESTORE_MARK } from "../shared/restores.ts";
import type { RecordLedgerClear, RecordLedgerPrune } from "./access.ts";
import { HOLD_MS } from "./hold.ts";

/**
 * The forget ledger of a forgotten tenant: kept while a copy of its database restored before
 * every recipient was told could still need the disclosures it holds, then cleared.
 */
export interface ForgottenLedger {
  /**
   * Removes the entries older than `keepFor`, at most once every `reconcileEvery`, as the periodic
   * reconciliation does while the tenant is not forgotten. Never rejects.
   */
  retain(now: Date): Promise<void>;
  /**
   * Raises the ledger's fence and clears the ledger, and resolves `null` once it did, or to when to
   * try again: at the next pass after a clear that removed part only, after a hold after a failure,
   * or once every entry written before the forgetting shows in a ledger whose reads lag its writes.
   * Never rejects.
   */
  clear(forgetting: TenantForgetting, now: Date): Promise<Date | null>;
  /**
   * Whether the ledger holds no entry and no mark of the tenant.
   */
  cleared(): Promise<boolean>;
}

export interface CreateForgottenLedgerArgs {
  readonly ledger: Pick<
    ForgetLedger,
    "clear" | "prune" | "visibilityDelayMs" | "read" | "readMark" | "fence"
  >;
  /**
   * `null` keeps every entry until the ledger is cleared.
   */
  readonly keepForMs: number | null;
  readonly reconcileEveryMs: number;
  readonly tenant: string;
  readonly logger: Logger;
  // Where each prune is recorded, as the reconciliation's: one that removed none is not.
  readonly recordPrune: RecordLedgerPrune;
  // Where each clear is recorded, as `clearForgetLedger`.
  readonly recordClear: RecordLedgerClear;
}

export interface CreateForgottenLedgerFunction {
  (args: CreateForgottenLedgerArgs): ForgottenLedger;
}

export const createForgottenLedger: CreateForgottenLedgerFunction = ({
  ledger,
  keepForMs,
  reconcileEveryMs,
  tenant,
  logger,
  recordPrune,
  recordClear,
}) => {
  const record = (outcome: "ok" | "failed", error: unknown) =>
    recordClear({ outcome, error, namedBy: tenant, former: false });
  let retainedAt = Number.NEGATIVE_INFINITY;
  return {
    retain: async (now) => {
      const { prune } = ledger;
      if (keepForMs === null || prune === undefined) return;
      const at = now.getTime();
      if (at - retainedAt < reconcileEveryMs) return;
      retainedAt = at;
      const before = new Date(at - keepForMs).toISOString();
      let entries: number;
      try {
        entries = await prune.call(ledger, { before });
      } catch (error) {
        logger.error("the forgotten tenant's forget ledger could not be pruned", {
          tenant,
          error,
        });
        await recordPrune({ outcome: "failed", error, before, entries: 0 });
        return;
      }
      await recordPrune({ outcome: "ok", error: undefined, before, entries });
    },
    clear: async (forgetting, now) => {
      // Nothing is appended for the tenant after its forgetting: once that is shown, all is.
      const shownAt = Date.parse(forgetting.at) + (ledger.visibilityDelayMs ?? 0);
      if (now.getTime() < shownAt) return new Date(shownAt);
      try {
        // Raised by the forgetting already, unless the ledger did not answer then: no instance
        // that has not heard of the forgetting appends after the clear.
        await ledger.fence.set({ state: "forgotten", tenant, since: forgetting.at });
        // Past now, so the rest waits for the next pass: this one spent its operations on a batch.
        if (!(await ledger.clear())) return new Date(now.getTime() + 1);
      } catch (error) {
        logger.error("the forgotten tenant's forget ledger could not be cleared", {
          tenant,
          error,
        });
        await record("failed", error);
        return new Date(now.getTime() + HOLD_MS);
      }
      await record("ok", undefined);
      logger.warn("tenant forgotten: its recipients are told, and its forget ledger cleared", {
        tenant,
      });
      return null;
    },
    cleared: async () =>
      (await ledger.read({ limit: 1 })).length === 0 &&
      (await ledger.readMark(RESTORE_MARK)).length === 0,
  };
};
