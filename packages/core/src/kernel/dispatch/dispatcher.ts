import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { EventNotifier, Unsubscribe } from "../../adapter/storage/event-notifier.ts";
import { isFenceError } from "../../adapter/storage/tenant-fence.ts";
import {
  DEFAULT_BACKOFF_BASE_DELAY_MS,
  DEFAULT_BACKOFF_MAX_DELAY_MS,
  DEFAULT_CATCH_UP_POLL_MS,
  DEFAULT_CATCH_UP_TIMEOUT_MS,
} from "../../config/defaults.ts";
import type { ErrorText } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { GuardedEventStore, ReadableEvents } from "../aggregate/upcasting.ts";
import { createMutex } from "../shared/mutex.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import type { UnreadableStatus } from "../shared/retention-status.ts";
import type { WorkWaits } from "../shared/work-vouch.ts";
import type { TracerFunction } from "../telemetry.ts";
import {
  type CheckpointedSubscriber,
  checkpointedByStore,
  type Delivery,
  type DeliveryFailure,
  type DeliveryOutcome,
  restsOn,
  type Subscriber,
  type SubscriberKind,
} from "./delivery.ts";
import type { LastFailures } from "./last-failures.ts";

// The subscribers that hand what they read to the app's own work.
const REACTIONS: ReadonlySet<SubscriberKind> = new Set(["policy", "process"]);

const untilNothingMoves = async (pass: () => Promise<boolean>): Promise<void> => {
  for (;;) {
    if (!(await pass())) return;
  }
};

export type {
  CheckpointedSubscriber,
  Delivery,
  DeliveryFailure,
  DeliveryOutcome,
  Subscriber,
  SubscriberKind,
} from "./delivery.ts";

/**
 * Where one subscriber stands: how far it has handled the stream, how many events it is behind the
 * head, and, while its batches keep failing, what it is stuck on. `position` is its checkpoint, or
 * the head when none of the events between them is for it, so a lag of 0 means it has nothing
 * left to do, not that its checkpoint is at the head.
 */
export interface SubscriberLag {
  readonly subscriber: string;
  readonly position: number;
  readonly lag: number;
  readonly failing?: SubscriberFailing;
}

/**
 * A subscriber whose position could not be read, with what this process saw it fail on, if
 * anything.
 */
export interface UnreadableSubscriberLag extends UnreadableStatus {
  readonly subscriber: string;
  readonly failing?: SubscriberFailing;
}

/**
 * A subscriber whose batches keep failing, as this process saw it: the event it is stuck on, the
 * last error, how many deliveries in a row failed, since when, and when background passes try it
 * again. Each process only knows about the failures it met itself; the lag, read from the
 * database, is what every process agrees on.
 */
export interface SubscriberFailing {
  readonly position: number;
  readonly eventId: string;
  readonly eventType: string;
  /**
   * The last error's class.
   */
  readonly errorName: string;
  /**
   * The last error's `code`, when it is a `BoundaError`.
   */
  readonly errorCode?: string;
  /**
   * The last error's message, only with `runtime.telemetry.errorText: "include"`.
   */
  readonly errorMessage?: string;
  readonly attempts: number;
  readonly since: string;
  readonly retryAt: string;
}

/**
 * How far the subscribers are behind the head of the global stream.
 */
export interface DispatcherLag {
  readonly lastPosition: number;
  readonly subscribers: readonly SubscriberLag[];
  readonly maxLag: number;
}

export interface DispatcherStandings extends Omit<DispatcherLag, "subscribers" | "maxLag"> {
  readonly subscribers: readonly (SubscriberLag | UnreadableSubscriberLag)[];
  readonly maxLag: number | null;
}

export interface CatchUpThroughArgs {
  readonly position: number;
  readonly aggregateType: string;
  readonly eventTypes: readonly string[];
}

export interface Dispatcher {
  start(): void;
  stop(): Promise<void>;
  /**
   * Resolves to whether any subscriber moved.
   */
  processOnce(): Promise<boolean>;
  runUntilIdle(): Promise<void>;
  catchUp(kind: SubscriberKind): Promise<void>;
  /**
   * Resolves to whether every projection reacting to `eventTypes` reached `position` in time.
   * It polls a projection another process holds instead of waiting on its lock, so it keeps no
   * connection waiting, and runs outside the pass mutex, since those locks keep deliveries apart.
   */
  catchUpThrough(args: CatchUpThroughArgs): Promise<boolean>;
  getLag(): Promise<DispatcherLag>;
  /**
   * `getLag` as the app reports it: a subscriber whose checkpoint cannot be read is logged and
   * reported unreadable rather than rejecting, and `maxLag` is then `null`.
   */
  standings(): Promise<DispatcherStandings>;
  /**
   * The subscriber's `position` as `getLag` reports it.
   */
  positionOf(subscriber: string): Promise<number>;
  /**
   * Forgets the failures this instance met, as after the database went back to an earlier copy:
   * every subscriber is tried again at once, its attempts counted from the first.
   */
  restored(): void;
}

interface FailingState {
  readonly failure: DeliveryFailure;
  readonly attempts: number;
  readonly since: number;
  readonly retryAt: number;
}

export interface CreateDispatcherArgs {
  readonly eventStore: GuardedEventStore;
  readonly checkpointStore: CheckpointStore;
  readonly subscribers: readonly (Subscriber | CheckpointedSubscriber)[];
  readonly batchSize: number;
  readonly pollIntervalMs: number;
  readonly backoff?: DispatcherBackoff;
  readonly catchUp?: DispatcherCatchUp;
  /**
   * Replaces `pollIntervalMs` once passes find nothing, only with a `notifier` to wake them.
   */
  readonly idleIntervalMs?: number;
  readonly notifier?: EventNotifier;
  /**
   * Where each subscriber's last failure is kept, its text sealed; without it, nowhere.
   */
  readonly lastFailures?: LastFailures;
  /**
   * Runs at the start of every pass, before anything is delivered, such as checking whether the
   * store was restored under the app.
   */
  readonly beforePass?: () => Promise<unknown>;
  // Runs at the end of every pass that delivered to the projections.
  readonly afterPass?: () => Promise<unknown>;
  // Whether the passes wait, read after `beforePass`: a pass that finds it so delivers nothing.
  readonly paused?: () => boolean;
  // Whether the reactions wait, asked before each, and what runs the deliveries of a pass, as what
  // they read is held to how the database stood then.
  readonly restoring?: WorkWaits;
  // Told of a delivery the tenant's fence refused, which counts as no failure.
  readonly refused?: (error: unknown) => void;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface DispatcherBackoff {
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
}

export interface DispatcherCatchUp {
  readonly timeoutMs: number;
  readonly pollIntervalMs: number;
}

export interface CreateDispatcherFunction {
  (args: CreateDispatcherArgs): Dispatcher;
}

/**
 * One mutex keeps passes from overlapping, so each subscriber sees events in order. Background
 * passes skip a subscriber another process holds, which spreads subscribers over instances; the
 * passes callers await wait for it, because they promise it has seen the stream. A notification
 * runs the next pass early, or marks it due while one runs; it never adds one.
 */
export const createDispatcher: CreateDispatcherFunction = ({
  eventStore,
  checkpointStore,
  subscribers,
  batchSize,
  pollIntervalMs,
  backoff = {
    baseDelayMs: DEFAULT_BACKOFF_BASE_DELAY_MS,
    maxDelayMs: DEFAULT_BACKOFF_MAX_DELAY_MS,
  },
  catchUp = { timeoutMs: DEFAULT_CATCH_UP_TIMEOUT_MS, pollIntervalMs: DEFAULT_CATCH_UP_POLL_MS },
  idleIntervalMs = pollIntervalMs,
  notifier,
  lastFailures,
  beforePass,
  afterPass,
  paused,
  restoring = { behind: () => false, during: (run) => run() },
  refused = () => undefined,
  clock,
  logger,
  errorText,
  tracer,
}) => {
  const mutex = createMutex();
  let cancelWait: (() => void) | undefined;
  let running = false;
  let idle = false;
  let due = false;
  let unsubscribe: Promise<Unsubscribe | undefined> = Promise.resolve(undefined);

  const delivering: readonly CheckpointedSubscriber[] = subscribers.map((subscriber) =>
    "deliver" in subscriber
      ? subscriber
      : checkpointedByStore({ subscriber, checkpointStore, logger, errorText, tracer }),
  );
  const read = (afterPosition: number) =>
    eventStore.readReadable({ afterPosition, limit: batchSize });
  const moving = new Set<DeliveryOutcome>(["advanced", "moved"]);
  const failing = new Map<string, FailingState>();
  const now = (): number => clock.now().getTime();
  const delayFor = (attempts: number): number =>
    Math.min(backoff.maxDelayMs, backoff.baseDelayMs * 2 ** (attempts - 1));

  // The subscribers whose last failure kept in the store this process has resolved, or found
  // past, since it started: a failure another instance or an earlier start met is resolved by the
  // first delivery that moves the subscriber here.
  const checked = new Set<string>();

  const record = async (subscriber: string, delivery: Delivery): Promise<void> => {
    const current = failing.get(subscriber);
    // A write a fence refused: the subscriber waits for the fence, nothing failed.
    if (delivery.outcome === "failed" && isFenceError(delivery.error)) {
      refused(delivery.error);
      return;
    }
    if (delivery.outcome === "failed") {
      const attempts = (current?.attempts ?? 0) + 1;
      failing.set(subscriber, {
        failure: delivery.failure,
        attempts,
        since: current?.since ?? now(),
        retryAt: now() + delayFor(attempts),
      });
      checked.delete(subscriber);
      await lastFailures?.record({
        subscriber,
        event: delivery.event,
        error: delivery.error,
        at: clock.now(),
      });
      return;
    }
    if (delivery.outcome === "advanced" && !checked.has(subscriber)) {
      checked.add(subscriber);
      await lastFailures?.resolve(subscriber, clock.now());
    }
    if (current === undefined || delivery.outcome === "busy" || delivery.outcome === "held") return;
    failing.delete(subscriber);
    if (delivery.outcome !== "advanced") return;
    for (const [other, state] of failing) {
      failing.set(other, { ...state, retryAt: Math.min(state.retryAt, now()) });
    }
  };

  // Subscribers at the same checkpoint share one read.
  const beyond = async (
    subscriber: CheckpointedSubscriber,
    position: number,
    reads: Map<number, Promise<ReadableEvents>>,
    head: number,
  ): Promise<number> => {
    if (subscriber.handles === undefined || position >= head) return position;
    let shared = reads.get(position);
    if (shared === undefined) {
      shared = read(position);
      reads.set(position, shared);
    }
    const { events, unreadable } = await shared;
    if (unreadable !== undefined || !restsOn({ handles: subscriber.handles, events, batchSize })) {
      return position;
    }
    return events[events.length - 1]?.position ?? position;
  };

  const standing = async (
    subscriber: CheckpointedSubscriber,
    reads: Map<number, Promise<ReadableEvents>>,
    head = Number.POSITIVE_INFINITY,
  ): Promise<number> => beyond(subscriber, await subscriber.position(), reads, head);

  const failingOf = (subscriber: string): { readonly failing?: SubscriberFailing } => {
    const current = failing.get(subscriber);
    return current === undefined
      ? {}
      : {
          failing: {
            ...current.failure,
            attempts: current.attempts,
            since: new Date(current.since).toISOString(),
            retryAt: new Date(current.retryAt).toISOString(),
          },
        };
  };

  const lagWith = async <T extends UnreadableSubscriberLag>(
    unreadable: (subscriber: string, error: unknown) => T,
  ): Promise<{
    readonly lastPosition: number;
    readonly subscribers: readonly (SubscriberLag | T)[];
    readonly maxLag: number;
  }> => {
    const lastPosition = await eventStore.lastPosition();
    const reads = new Map<number, Promise<ReadableEvents>>();
    const subscribers = await Promise.all(
      delivering.map(async (subscriber): Promise<SubscriberLag | T> => {
        // Only the checkpoint is the subscriber's own: the events past it are the stream's, whose
        // failure leaves the whole lag unread.
        let checkpoint: number;
        try {
          checkpoint = await subscriber.position();
        } catch (error) {
          return unreadable(subscriber.name, error);
        }
        const position = await beyond(subscriber, checkpoint, reads, lastPosition);
        return {
          subscriber: subscriber.name,
          position,
          lag: Math.max(0, lastPosition - position),
          ...failingOf(subscriber.name),
        };
      }),
    );
    return {
      lastPosition,
      subscribers,
      maxLag: Math.max(0, ...subscribers.map((each) => ("unreadable" in each ? 0 : each.lag))),
    };
  };

  const backingOff = (subscriber: string): boolean => {
    const current = failing.get(subscriber);
    return current !== undefined && now() < current.retryAt;
  };

  const sleep = (milliseconds: number): Promise<void> =>
    new Promise((resolve) => {
      clock.after(milliseconds, resolve);
    });

  /**
   * Never rejects: the command it waits for has committed, so a storage error only means the read
   * model is not known to have caught up.
   */
  const reach = async (
    subscriber: CheckpointedSubscriber,
    position: number,
    deadline: number,
  ): Promise<boolean> => {
    try {
      for (;;) {
        if ((await subscriber.position()) >= position) return true;
        if (now() >= deadline || backingOff(subscriber.name)) return false;
        const delivery = await subscriber.deliver({ read, batchSize, wait: false });
        await record(subscriber.name, delivery);
        if (delivery.outcome === "failed") return false;
        if (!moving.has(delivery.outcome)) await sleep(catchUp.pollIntervalMs);
      }
    } catch (error) {
      logger.error("read model catch-up failed", {
        subscriber: subscriber.name,
        error,
      });
      return false;
    }
  };

  const deliverAll = async (
    wait: boolean,
    patient: boolean,
    only: SubscriberKind | undefined,
  ): Promise<boolean> => {
    let advanced = false;
    for (const subscriber of delivering) {
      if (only !== undefined && subscriber.kind !== only) continue;
      if (REACTIONS.has(subscriber.kind) && restoring.behind()) continue;
      if (patient && backingOff(subscriber.name)) continue;
      const delivery = await subscriber.deliver({ read, batchSize, wait });
      await record(subscriber.name, delivery);
      advanced = moving.has(delivery.outcome) || advanced;
    }
    return advanced;
  };

  const pass = async (wait: boolean, patient: boolean, only?: SubscriberKind): Promise<boolean> => {
    await beforePass?.();
    if (paused?.() === true) return false;
    const advanced = await restoring.during(() => deliverAll(wait, patient, only));
    if (only === undefined || only === "projection") await afterPass?.();
    return advanced;
  };

  const background = async (): Promise<void> => {
    due = false;
    let advanced = true;
    try {
      advanced = await mutex.run(() => pass(false, true));
    } catch (error) {
      logger.error("dispatcher pass failed", { error });
    }
    idle = notifier !== undefined && !advanced;
    // `stop()` only drains the passes queued when it was called: one started now would outlive it.
    if (due && running) {
      await background();
      return;
    }
    schedule();
  };

  const schedule = (): void => {
    if (!running) return;
    cancelWait?.();
    const interval = idle ? idleIntervalMs : pollIntervalMs;
    const retries = [...failing.values()].map(({ retryAt }) => Math.max(0, retryAt - now()));
    cancelWait = clock.after(Math.min(interval, ...retries), () => {
      cancelWait = undefined;
      void background();
    });
  };

  const wake = (): void => {
    if (!running) return;
    if (cancelWait === undefined) {
      due = true;
      return;
    }
    cancelWait();
    cancelWait = undefined;
    void background();
  };

  return {
    start: () => {
      if (running) return;
      running = true;
      idle = false;
      if (notifier !== undefined) {
        unsubscribe = notifier.subscribe(wake).catch((error: unknown) => {
          logger.error("dispatcher could not subscribe to notifications; polling", { error });
          return undefined;
        });
      }
      schedule();
    },
    stop: async () => {
      running = false;
      cancelWait?.();
      cancelWait = undefined;
      const release = await unsubscribe;
      unsubscribe = Promise.resolve(undefined);
      await release?.();
      await mutex.drain();
    },
    processOnce: () => mutex.run(() => pass(true, false)),
    runUntilIdle: () => untilNothingMoves(() => mutex.run(() => pass(true, false))),
    catchUp: (kind) => untilNothingMoves(() => mutex.run(() => pass(true, true, kind))),
    catchUpThrough: async ({ position, aggregateType, eventTypes }) => {
      const deadline = now() + catchUp.timeoutMs;
      const reacting = delivering.filter((subscriber) =>
        eventTypes.some(
          (type) => subscriber.reactsTo?.(qualifiedEventType(aggregateType, type)) === true,
        ),
      );
      const reached = await Promise.all(
        reacting.map(async (subscriber) => ({
          subscriber: subscriber.name,
          reached: await reach(subscriber, position, deadline),
        })),
      );
      const behind = reached.filter((entry) => !entry.reached).map((entry) => entry.subscriber);
      if (behind.length === 0) return true;
      logger.warn("read models did not catch up with the command in time", {
        position,
        subscribers: behind,
        timeoutMs: catchUp.timeoutMs,
      });
      return false;
    },
    restored: () => {
      failing.clear();
      checked.clear();
    },
    positionOf: async (name) => {
      const subscriber = delivering.find((each) => each.name === name);
      return subscriber === undefined ? checkpointStore.get(name) : standing(subscriber, new Map());
    },
    getLag: () =>
      lagWith((_subscriber, error): never => {
        throw error;
      }),
    standings: async () => {
      const lag = await lagWith((subscriber, error): UnreadableSubscriberLag => {
        logger.error("a subscriber's checkpoint could not be read", { subscriber, error });
        return { subscriber, unreadable: true, ...failingOf(subscriber) };
      });
      // A subscriber not read may be the furthest behind: no maximum stands for it.
      return lag.subscribers.some((each) => "unreadable" in each) ? { ...lag, maxLag: null } : lag;
    },
  };
};
