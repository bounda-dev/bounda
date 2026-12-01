import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { ConfigurationError } from "../../contracts/errors.ts";

export interface StrongForgetLedgerFunction {
  (ledger: ForgetLedger): ForgetLedger;
}

// Refuses a ledger that still declares how late its reads may show a write: the reconciliation
// never reads below its cursor again, so no bound makes such a store safe.
export const strongForgetLedger: StrongForgetLedgerFunction = (ledger) => {
  if (ledger.visibilityDelayMs !== undefined) {
    throw new ConfigurationError(
      "A forget ledger declares visibilityDelayMs, which Bounda no longer takes: a forget ledger must show every write it accepted to the next read, and an entry a lagging store shows late is never applied again after a restore. Keep the ledger in a strongly consistent store and remove visibilityDelayMs",
    );
  }
  return ledger;
};
