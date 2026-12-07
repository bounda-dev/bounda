import type { Logger } from "../../contracts/logger.ts";

export interface CreateThawArgs {
  readonly frozenAtStart: boolean;
  readonly logger: Logger;
}

// What the start of a frozen tenant leaves for its thaw, done in order once it thaws.
export interface Thaw {
  // Runs `step` now, or leaves it for the thaw when the tenant was frozen at the start.
  unlessFrozen(step: () => Promise<void>): Promise<void>;
  defer(step: () => Promise<void>): void;
  // Right after the step under way.
  deferNext(step: () => Promise<void>): void;
  settle(): Promise<void>;
}

export interface CreateThawFunction {
  (args: CreateThawArgs): Thaw;
}

export const createThaw: CreateThawFunction = ({ frozenAtStart, logger }) => {
  const deferred: (() => Promise<void>)[] = [];
  const unlessFrozen = async (step: () => Promise<void>): Promise<void> => {
    if (frozenAtStart) deferred.push(step);
    else await step();
  };
  // Each in turn, kept until it went through: one that fails is logged and tried again on the
  // next pass, which goes on meanwhile.
  const settleDeferred = async (): Promise<void> => {
    for (let step = deferred[0]; step !== undefined; step = deferred[0]) {
      try {
        await step();
      } catch (error) {
        logger.error("what the start left for the tenant to thaw could not be done yet", {
          error,
        });
        return;
      }
      deferred.shift();
    }
  };
  return {
    unlessFrozen,
    defer: (step) => {
      deferred.push(step);
    },
    deferNext: (step) => {
      deferred.splice(1, 0, step);
    },
    settle: settleDeferred,
  };
};
