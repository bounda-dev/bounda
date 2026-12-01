import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import { ConfigurationError } from "../../contracts/errors.ts";

export interface StrongForgetLedgerFunction {
  (ledger: ForgetLedger): ForgetLedger;
}

// Refuses a ledger the reconciliation could read past an entry of: one that declares how late its
// reads may show a write, and one without `readLanded`, read by time, which never shows again a
// write that lands after a read passed its time. The reconciliation never reads below its cursor
// again.
export const strongForgetLedger: StrongForgetLedgerFunction = (ledger) => {
  if (ledger.visibilityDelayMs !== undefined) {
    throw new ConfigurationError(
      "A forget ledger declares visibilityDelayMs, which Bounda no longer takes: a forget ledger must show every write it accepted to the next read, and an entry a lagging store shows late is never applied again after a restore. Keep the ledger in a strongly consistent store and remove visibilityDelayMs",
    );
  }
  if (typeof ledger.readLanded !== "function") {
    throw new ConfigurationError(
      "A forget ledger has no readLanded, which every forget ledger now gives: read by time, an entry that lands after a reconciliation read past its time is never applied again after a restore. Give it readLanded, which hands its entries out in the order it took them, each with where it landed",
    );
  }
  return ledger;
};
