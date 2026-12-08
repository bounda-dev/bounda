import { v7 as uuidV7 } from "uuid";

/**
 * Produces the identifiers the runtime assigns to events, commands and executions. None may end
 * with `:refused`, the form the forget ledger keeps for the withdrawal of an intention, a refused
 * redaction's or that of a change of restrictions given up: the app refuses such an id with
 * `ConfigurationError`.
 */
export interface IdGenerator {
  next(): string;
}

export const uuidV7IdGenerator: IdGenerator = {
  next: () => uuidV7(),
};

export interface CreateSequentialIdGeneratorArgs {
  readonly prefix?: string;
}

export interface CreateSequentialIdGeneratorFunction {
  (args?: CreateSequentialIdGeneratorArgs): IdGenerator;
}

/**
 * A deterministic generator for tests: `prefix-1`, `prefix-2`, and so on.
 */
export const createSequentialIdGenerator: CreateSequentialIdGeneratorFunction = ({
  prefix = "id",
} = {}) => {
  let counter = 0;
  return {
    next: () => {
      counter += 1;
      return `${prefix}-${counter}`;
    },
  };
};
