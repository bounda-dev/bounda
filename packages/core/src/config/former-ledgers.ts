import type { AdapterDefinition } from "../adapter/adapter-definition.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import {
  type ForgetLedgerSource,
  sharesStorage,
  storeOf,
} from "../kernel/personal-data/forget-ledger.ts";

export interface CheckFormerLedgersArgs {
  readonly storage: AdapterDefinition;
  readonly forgetLedger: ForgetLedgerSource | undefined;
  readonly formerForgetLedgers: readonly ForgetLedgerSource[];
}

export interface CheckFormerLedgersFunction {
  (args: CheckFormerLedgersArgs): void;
}

// A store is told apart by what `storeOf` reads before anything is opened: a definition by itself,
// an adapter by its kind and options. One that tells itself apart by `storeId` alone is told apart
// when a walk opens it, which reads it once.
export const checkFormerLedgers: CheckFormerLedgersFunction = ({
  storage,
  forgetLedger,
  formerForgetLedgers,
}) => {
  for (const [index, former] of formerForgetLedgers.entries()) {
    const path = `runtime.personalData.formerForgetLedgers[${index}]`;
    if (former.kind === "bounda-adapter" && sharesStorage(former, storage)) {
      throw new ConfigurationError(
        `${path} points at the storage's own database, where no forget ledger was ever kept: remove it`,
      );
    }
    if (forgetLedger !== undefined && storeOf(former) === storeOf(forgetLedger)) {
      throw new ConfigurationError(
        `${path} is the ledger in force, runtime.personalData.forgetLedger.store: name only the ledgers the entries were kept in before`,
      );
    }
  }
};
