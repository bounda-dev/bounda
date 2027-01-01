import type { StoredEvent } from "../../contracts/event.ts";

// Past these a batch gains nothing, and every event of one is in memory at once.
const MAX_BATCHES_IN_ONE = 5;
const MAX_EVENTS = 1_000;
// In characters of the events' payloads: a Durable Object has little memory.
const MAX_TEXT = 4_000_000;

// Measuring one payload in this many tells their size well enough, at no cost that shows.
const SAMPLE = 10;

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
}

export interface RebuildPace {
  // `left` is what `maxEvents` has left, which one batch of `dispatcher.batchSize` may go past.
  readonly next: (left: number) => number;
  readonly took: (batch: PacedBatch) => void;
}

export interface CreateRebuildPaceFunction {
  (args: { readonly batchSize: number }): RebuildPace;
}

/**
 * How many events a rebuild reads at once. Nobody waits for its table, and a batch costs the same
 * few statements however much it holds, so it goes from `dispatcher.batchSize` up while its batches
 * go through whole, and back when one does not: what a batch leaves is read again.
 */
export const createRebuildPace: CreateRebuildPaceFunction = ({ batchSize }) => {
  const most = Math.max(batchSize, Math.min(batchSize * MAX_BATCHES_IN_ONE, MAX_EVENTS));
  let size = batchSize;
  let grows = true;
  return {
    next: (left) => Math.max(batchSize, Math.min(size, Math.ceil(left))),
    took: ({ events, done, runs }) => {
      // The larger the batch, the more each such key undoes, and the next ones will lack some too.
      if (runs > 1) grows = false;
      if (!grows) {
        size = batchSize;
        return;
      }
      const sampled = events.filter((_, index) => index % SAMPLE === 0);
      const text = sampled.reduce((sum, { payload }) => sum + textOf(payload), 0) / sampled.length;
      const wanted = done < events.length ? done : size * 2;
      size = Math.max(batchSize, Math.min(wanted, most, Math.floor(MAX_TEXT / Math.max(text, 1))));
    },
  };
};
