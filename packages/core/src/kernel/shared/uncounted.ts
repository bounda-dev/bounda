import { RestoreUnreconciledError } from "../../contracts/errors.ts";
import { metNewerCode } from "./newer-code.ts";
import { thrownValue } from "./retry.ts";

export interface MetRestoreFunction {
  (error: unknown): boolean;
}

// Whether the work read a database restored from an earlier copy, which the forget ledger is not
// reconciled with yet, or was not when it read.
export const metRestore: MetRestoreFunction = (error) =>
  thrownValue(error) instanceof RestoreUnreconciledError;

export interface WaitsUncountedFunction {
  (error: unknown): boolean;
}

// Whether the work waits for something no attempt of its own can bring, so none counts and it is
// never given up: newer code, or the reconciliation of a restored database.
export const waitsUncounted: WaitsUncountedFunction = (error) =>
  metNewerCode(error) || metRestore(error);
