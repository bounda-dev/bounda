import type { StoredEvent } from "../../contracts/event.ts";

// Past these a batch gains nothing, and every event of one is in memory at once.
const MAX_BATCHES_IN_ONE = 5;
const MAX_EVENTS = 1_000;
// In characters of the events' payloads: a Durable Object has little memory.
const MAX_TEXT = 4_000_000;

// Measuring one payload in this many tells their size well enough, at no cost that shows.
const SAMPLE = 10;

// How many batches have to go well before one larger than what ran over is tried again.
const CALM = 10;

const textOf = (payload: unknown): number => {
  try {
    return JSON.stringify(payload)?.length ?? 0;
  } catch {
    // What an upcast returns need not be JSON.
    return MAX_TEXT;
  }
};

export interface PacedBatch {
  readonly events: readonly Pick<StoredEvent, "payload">[];
  // How many of them fit in the time a batch has.
  readonly done: number;
  // How many times it was projected: a person's key it turned out to need undoes it all.
  readonly runs: number;
  // How long its transaction was open, the wait for it left out and the sealing of what went through `client.raw` included.
  readonly ms: number;
}

export interface RebuildPace {
  // `left` is what `maxEvents` has left, which one batch of `dispatcher.batchSize` may go past.
  readonly next: (left: number) => number;
  readonly took: (batch: PacedBatch) => void;
}

export interface CreateRebuildPaceFunction {
  (args: {
    readonly batchSize: number;
    // `dispatcher.projectionBatchTime`.
    readonly maxMs: number;
  }): RebuildPace;
}

/**
 * How many events a rebuild reads at once. Nobody waits for its table, and a batch costs the same
 * few statements however much it holds, so it goes from `dispatcher.batchSize` up for as long as
 * twice as many events would fit in the time a batch has: what does not fit is read again.
 */
export const createRebuildPace: CreateRebuildPaceFunction = ({ batchSize, maxMs }) => {
  let ceiling = Math.max(batchSize, Math.min(batchSize * MAX_BATCHES_IN_ONE, MAX_EVENTS));
  let most = ceiling;
  let calm = 0;
  let size = batchSize;
  return {
    next: (left) => Math.max(batchSize, Math.min(size, Math.ceil(left))),
    took: ({ events, done, runs, ms }) => {
      // In a Durable Object the clock may stand still while it works, which says nothing of a batch.
      const fits = ms > 0 && ms * 2 <= maxMs;
      // The larger the batch, the more each such key undoes, and the next ones will lack some too.
      if (runs > 1) ceiling = batchSize;
      if (done < events.length || ms > maxMs) {
        // For a while, or every other batch would grow past it again.
        most = Math.max(batchSize, done < events.length ? done : Math.floor(done / 2));
        calm = 0;
      } else if (fits) {
        calm += 1;
        if (calm % CALM === 0) most = Math.min(most * 2, ceiling);
      }
      most = Math.min(most, ceiling);
      const sampled = events.filter((_, index) => index % SAMPLE === 0);
      const text = sampled.reduce((sum, { payload }) => sum + textOf(payload), 0) / sampled.length;
      const room = Math.floor(MAX_TEXT / Math.max(text, 1));
      size = Math.max(batchSize, Math.min(fits ? size * 2 : size, most, room));
    },
  };
};
