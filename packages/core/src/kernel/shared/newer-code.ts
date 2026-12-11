import {
  CategoryAheadError,
  CommandAheadError,
  ForgetLedgerEntryAheadError,
  SchemaAheadError,
} from "../../contracts/errors.ts";
import { thrownValue } from "./retry.ts";

export interface MetNewerCodeFunction {
  (error: unknown): boolean;
}

/**
 * Whether the work stopped at what newer code wrote: an event or a scheduled command this code does
 * not read, keys of a category it does not declare, or a forget ledger's entry it does not know.
 * Such work waits for that code, spending none of its attempts.
 */
export const metNewerCode: MetNewerCodeFunction = (error) => {
  const thrown = thrownValue(error);
  return (
    thrown instanceof SchemaAheadError ||
    thrown instanceof CategoryAheadError ||
    thrown instanceof CommandAheadError ||
    thrown instanceof ForgetLedgerEntryAheadError
  );
};
