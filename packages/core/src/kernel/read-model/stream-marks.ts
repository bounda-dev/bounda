import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { freshMark } from "./seal-marks.ts";

const STREAM_MARK_PREFIX = "restore:event:";
const REACHED_PREFIX = "restore:reached:";
const BEHIND_MARK_PREFIX = "restore:behind:";

export interface SubscriberRowFunction {
  (subscriber: string): string;
}

/**
 * The row, beside a subscriber's checkpoint in a read model's database of its own, that names the
 * event at the checkpoint by `eventMark`: what tells whether the stream still holds what the
 * subscriber read, since positions are taken again after a restore.
 */
export const streamMarkOf: SubscriberRowFunction = (subscriber) =>
  `${STREAM_MARK_PREFIX}${subscriber}`;

/**
 * The row, in the storage's database, of the furthest checkpoint the instances saw that subscriber
 * of a read model's own database reach: a checkpoint behind it went back with a copy.
 */
export const reachedOf: SubscriberRowFunction = (subscriber) => `${REACHED_PREFIX}${subscriber}`;

/**
 * The row, beside a subscriber's checkpoint in a read model's database of its own, of a mark drawn
 * afresh by every batch that moved the checkpoint on from behind the furthest it was seen to reach:
 * a copy put back and projected again stands where it stood, and holds the rows it held, but not
 * this mark.
 */
export const behindMarkOf: SubscriberRowFunction = (subscriber) =>
  `${BEHIND_MARK_PREFIX}${subscriber}`;

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MARK_BITS = (1n << 52n) - 1n;

export interface EventMarkFunction {
  (id: string): number;
}

/**
 * An event's id as a number a checkpoint holds exactly: 52 bits of its 64-bit FNV-1a.
 */
export const eventMark: EventMarkFunction = (id) => {
  let hash = FNV_OFFSET;
  for (let index = 0; index < id.length; index += 1) {
    hash = ((hash ^ BigInt(id.charCodeAt(index))) * FNV_PRIME) & 0xffffffffffffffffn;
  }
  return Number(hash & MARK_BITS);
};

export interface MarkedCompareAndSetArgs {
  readonly checkpoints: CheckpointStore;
  /**
   * The storage's checkpoints, where the furthest the subscriber was seen to reach is kept.
   */
  readonly reached: Pick<CheckpointStore, "get">;
  readonly subscriber: string;
  /**
   * The batch whose last event the checkpoint moves to.
   */
  readonly events: readonly StoredEvent[];
}

export interface MarkedCompareAndSetFunction {
  (args: MarkedCompareAndSetArgs): (expected: number, position: number) => Promise<boolean>;
}

/**
 * A checkpoint's compare-and-set that, in the same transaction, marks the event it moved to, and
 * draws the subscriber's `behindMarkOf` when it moved on from behind the furthest it was seen to
 * reach.
 */
export const markedCompareAndSet: MarkedCompareAndSetFunction =
  ({ checkpoints, reached, subscriber, events }) =>
  async (expected, position) => {
    if (!(await checkpoints.compareAndSet(subscriber, expected, position))) return false;
    const event = events.find((candidate) => candidate.position === position);
    if (event !== undefined) await checkpoints.set(streamMarkOf(subscriber), eventMark(event.id));
    // Read here, once the checkpoint is found where the batch started: read before the transaction,
    // it may predate a raise past a copy put back at that very checkpoint since.
    if (expected < (await reached.get(reachedOf(subscriber)))) {
      await checkpoints.set(behindMarkOf(subscriber), freshMark());
    }
    return true;
  };
