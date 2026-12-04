import { CategoryAheadError, SchemaAheadError } from "../../contracts/errors.ts";
import { thrownValue } from "./retry.ts";

export interface MetNewerCodeFunction {
  (error: unknown): boolean;
}

/**
 * Whether the work stopped at what newer code wrote: an event this code does not read, or keys of
 * a category it does not declare. Such work waits for that code, spending none of its attempts.
 */
export const metNewerCode: MetNewerCodeFunction = (error) => {
  const thrown = thrownValue(error);
  return thrown instanceof SchemaAheadError || thrown instanceof CategoryAheadError;
};
