import type { Span } from "@opentelemetry/api";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { ErrorText } from "../../config/types.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { unreadOf } from "../aggregate/unread.ts";
import type { ReadableEvents, UnreadableEvent } from "../aggregate/upcasting.ts";
import { type ErrorFields, errorFields } from "../shared/error-fields.ts";
import { ATTRIBUTES, type TracerFunction, traced } from "../telemetry.ts";

/**
 * What a subscriber does with the events it receives: keep a read model up to date, run policies,
 * drive processes, snapshot an aggregate's state, record when each person was last active, for
 * the retention of personal data, or copy each forgetting to the forget ledger.
 */
export type SubscriberKind =
  | "projection"
  | "policy"
  | "process"
  | "snapshot"
  | "retention"
  | "forget-ledger";

/**
 * `process` resolves to how many leading events of the batch are done; the rest is delivered
 * again. Throwing holds the whole batch, except a `PartialBatchError`, whose `done` events commit.
 */
export interface Subscriber {
  readonly name: string;
  readonly kind: SubscriberKind;
  /**
   * Whether the event gives the subscriber work. Without it, every event does. See `restsOn`.
   */
  readonly handles?: (event: StoredEvent) => boolean;
  /**
   * Whether a policy or process subscriber reads the event to know where it goes: an event an
   * upcast threw on that it reads stops it, as it stops any other subscriber that takes it.
   */
  readonly readsToRoute?: (event: StoredEvent) => boolean;
  /**
   * `span` is the batch's `bounda.subscriber` span.
   */
  process(events: readonly StoredEvent[], span: Span): Promise<number>;
}

/**
 * `busy`: another holder had the subscriber and the delivery did not wait. `advanced` may cover
 * only part of the batch. `moved`: someone else moved the checkpoint; the next delivery reads from
 * there. `held` and `failed` deliver the batch again.
 */
export type DeliveryOutcome = "idle" | "busy" | "advanced" | "held" | "moved" | "failed";

/**
 * Points at the batch's first event when the subscriber could not tell which one failed.
 */
export interface DeliveryFailure extends Omit<ErrorFields, "errorStack"> {
  readonly position: number;
  readonly eventId: string;
  readonly eventType: string;
}

const withoutStack = ({
  errorStack: _stack,
  ...fields
}: ErrorFields): Omit<ErrorFields, "errorStack"> => fields;

/**
 * A failed delivery also carries the event it failed on and what it threw, for the record the
 * dispatcher keeps of it.
 */
export type Delivery =
  | { readonly outcome: Exclude<DeliveryOutcome, "failed"> }
  | {
      readonly outcome: "failed";
      readonly failure: DeliveryFailure;
      readonly event: StoredEvent;
      readonly error: unknown;
    };

/**
 * Thrown by `process` when the first `done` events went through and the next one threw `cause`.
 */
export class PartialBatchError extends Error {
  readonly done: number;

  constructor(done: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "PartialBatchError";
    this.done = done;
  }
}

export interface DeliverArgs {
  /**
   * Reads at most `batchSize` events, up to the first one newer code wrote.
   */
  readonly read: (afterPosition: number) => Promise<ReadableEvents>;
  readonly batchSize: number;
  readonly wait: boolean;
}

export interface RestsOnArgs {
  readonly handles: ((event: StoredEvent) => boolean) | undefined;
  /**
   * What a delivery from the subscriber's checkpoint reads.
   */
  readonly events: readonly StoredEvent[];
  readonly batchSize: number;
}

export interface RestsOnFunction {
  (args: RestsOnArgs): boolean;
}

/**
 * A subscriber rests while nothing between its checkpoint and the head is for it: its checkpoint
 * stays put, with no write and nothing to wake for, and moves past those events with the next
 * batch it handles. A full batch is never rested on, so what lies behind a checkpoint at rest is
 * always less than one read. The dispatcher's deliveries, its lag and the deadlines that wait for
 * the reactive runners all ask this, so they agree on when a subscriber has nothing left to do.
 */
export const restsOn: RestsOnFunction = ({ handles, events, batchSize }) =>
  handles !== undefined && events.length < batchSize && !events.some(handles);

export interface CheckpointedSubscriber {
  readonly name: string;
  readonly kind: SubscriberKind;
  /**
   * Takes a qualified type (`order.OrderPlaced`). A subscriber without it is never waited for on
   * behalf of a command.
   */
  readonly reactsTo?: (qualifiedEventType: string) => boolean;
  readonly handles?: (event: StoredEvent) => boolean;
  position(): Promise<number>;
  deliver(args: DeliverArgs): Promise<Delivery>;
}

export interface CheckpointClaim {
  get(): Promise<number>;
  compareAndSet(expected: number, position: number): Promise<boolean>;
}

export type Claimed<T> =
  | { readonly acquired: true; readonly value: T }
  | { readonly acquired: false };

export interface ClaimArgs<Claim extends CheckpointClaim, T> {
  readonly wait: boolean;
  /**
   * The batch `work` processes, read before the claim: what a claim may prepare outside it.
   */
  readonly events: readonly StoredEvent[];
  readonly work: (claim: Claim) => Promise<T>;
}

export interface ClaimFunction<Claim extends CheckpointClaim> {
  <T>(args: ClaimArgs<Claim, T>): Promise<Claimed<T>>;
}

export interface CreateCheckpointedSubscriberArgs<Claim extends CheckpointClaim> {
  readonly name: string;
  readonly kind: SubscriberKind;
  readonly position: () => Promise<number>;
  /**
   * When the claim is a transaction, throwing out of `work` must undo everything done inside it.
   */
  readonly claim: ClaimFunction<Claim>;
  readonly process: (events: readonly StoredEvent[], claim: Claim, span: Span) => Promise<number>;
  readonly handles?: (event: StoredEvent) => boolean;
  readonly readsToRoute?: (event: StoredEvent) => boolean;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface CreateCheckpointedSubscriberFunction {
  <Claim extends CheckpointClaim>(
    args: CreateCheckpointedSubscriberArgs<Claim>,
  ): CheckpointedSubscriber;
}

class DeliveryStopped extends Error {
  readonly outcome: "held" | "moved";

  constructor(outcome: "held" | "moved") {
    super(outcome);
    this.outcome = outcome;
  }
}

/**
 * The batch is read before the claim so an idle pass takes no lock, and the checkpoint is checked
 * again under it so a batch someone else moved past is never applied. Holding or finding it moved
 * throws out of the claim, so a transactional claim rolls back what the batch wrote.
 */
export const createCheckpointedSubscriber: CreateCheckpointedSubscriberFunction = ({
  name,
  kind,
  position,
  claim,
  process,
  handles,
  readsToRoute,
  logger,
  errorText,
  tracer,
}) => {
  const commit = (
    afterPosition: number,
    events: readonly StoredEvent[],
    wait: boolean,
    span: Span,
  ) =>
    claim({
      wait,
      events,
      work: async (held) => {
        if ((await held.get()) !== afterPosition) throw new DeliveryStopped("moved");
        const done = await process(events, held, span);
        const last = events[Math.min(done, events.length) - 1];
        if (last === undefined) throw new DeliveryStopped("held");
        if (!(await held.compareAndSet(afterPosition, last.position))) {
          throw new DeliveryStopped("moved");
        }
      },
    });

  /**
   * The failed claim rolled back the events that went through, so they are committed again alone.
   */
  const salvage = async (
    afterPosition: number,
    events: readonly StoredEvent[],
    wait: boolean,
    span: Span,
  ): Promise<void> => {
    try {
      const claimed = await commit(afterPosition, events, wait, span);
      if (!claimed.acquired) return;
      logger.info("subscriber applied the events before the one that failed", {
        subscriber: name,
        afterPosition,
        through: events[events.length - 1]?.position,
      });
    } catch (error) {
      if (error instanceof DeliveryStopped) return;
      logger.error("subscriber could not apply the events before the one that failed", {
        subscriber: name,
        afterPosition,
        error,
      });
    }
  };

  const failedAt = (event: StoredEvent, error: unknown): Delivery => ({
    outcome: "failed",
    failure: {
      position: event.position,
      eventId: event.id,
      eventType: event.type,
      ...withoutStack(errorFields({ error, errorText })),
    },
    event,
    error,
  });

  const attempt = async (
    afterPosition: number,
    events: readonly StoredEvent[],
    first: StoredEvent,
    wait: boolean,
    span: Span,
  ): Promise<Delivery> => {
    try {
      const claimed = await commit(afterPosition, events, wait, span);
      return { outcome: claimed.acquired ? "advanced" : "busy" };
    } catch (error) {
      if (error instanceof DeliveryStopped) return { outcome: error.outcome };
      const done = error instanceof PartialBatchError ? error.done : 0;
      const cause = error instanceof PartialBatchError ? error.cause : error;
      const failed = events[done] ?? first;
      logger.error("subscriber failed; batch will be redelivered", {
        subscriber: name,
        afterPosition,
        failedPosition: failed.position,
        error: cause,
      });
      if (done > 0) await salvage(afterPosition, events.slice(0, done), wait, span);
      return failedAt(failed, cause);
    }
  };

  // The subscriber stops before an event newer code wrote, whether or not it handles it: what
  // reads it is the code that wrote it.
  const stopped = (afterPosition: number, { event, error }: UnreadableEvent): Delivery => {
    logger.warn("subscriber waits at an event this code cannot read", {
      subscriber: name,
      afterPosition,
      failedPosition: event.position,
      error,
    });
    return failedAt(event, error);
  };

  // Policies and processes fail each reaction on its own, through the inbox and its letters, so
  // an event an upcast threw on reaches their batch like any other, for each reaction that takes it
  // to fail on, unless they read it to know where it goes: that, as any other subscriber that takes
  // one, fails on it before its batch reaches it, so nothing of it is lost or overtaken.
  const stopsAt = (event: StoredEvent): boolean =>
    kind === "policy" || kind === "process"
      ? (readsToRoute?.(event) ?? false)
      : (handles?.(event) ?? true);
  const unreadTaken = (events: readonly StoredEvent[]): number =>
    events.findIndex((event) => unreadOf(event) !== undefined && stopsAt(event));

  const unread = (afterPosition: number, event: StoredEvent): Delivery => {
    const error = unreadOf(event)?.error;
    logger.error("subscriber failed; batch will be redelivered", {
      subscriber: name,
      afterPosition,
      failedPosition: event.position,
      error,
    });
    return failedAt(event, error);
  };

  return {
    name,
    kind,
    ...(handles === undefined ? {} : { handles }),
    position,
    deliver: async ({ read, batchSize, wait }) => {
      const afterPosition = await position();
      const batch = await read(afterPosition);
      const taken = unreadTaken(batch.events);
      const [at] = batch.events;
      if (taken === 0 && at !== undefined) return unread(afterPosition, at);
      // Cut before the event it fails on, the batch is never rested on: it moves the checkpoint
      // up to that event.
      const { events, unreadable } =
        taken === -1 ? batch : { events: batch.events.slice(0, taken) };
      const [first] = events;
      if (first === undefined) {
        return unreadable === undefined ? { outcome: "idle" } : stopped(afterPosition, unreadable);
      }
      if (taken === -1 && unreadable === undefined && restsOn({ handles, events, batchSize })) {
        return { outcome: "idle" };
      }
      return traced({
        tracer,
        name: `bounda.subscriber ${name}`,
        attributes: {
          [ATTRIBUTES.subscriber]: name,
          [ATTRIBUTES.subscriberKind]: kind,
          [ATTRIBUTES.afterPosition]: afterPosition,
          [ATTRIBUTES.eventCount]: events.length,
        },
        errorText,
        run: async (span) => {
          const delivery = await attempt(afterPosition, events, first, wait, span);
          if (delivery.outcome === "moved") {
            logger.warn("checkpoint moved by someone else; batch will be redelivered from there", {
              subscriber: name,
              afterPosition,
              current: await position(),
            });
          }
          span.setAttribute(ATTRIBUTES.outcome, delivery.outcome);
          return delivery;
        },
      });
    },
  };
};

export interface CheckpointedByStoreArgs {
  readonly subscriber: Subscriber;
  readonly checkpointStore: CheckpointStore;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface CheckpointedByStoreFunction {
  (args: CheckpointedByStoreArgs): CheckpointedSubscriber;
}

/**
 * Claims without a lock: `compareAndSet` alone guards the checkpoint, which is enough for policies
 * and processes because the inbox ledger already runs each handler once.
 */
export const checkpointedByStore: CheckpointedByStoreFunction = ({
  subscriber,
  checkpointStore,
  logger,
  errorText,
  tracer,
}) =>
  createCheckpointedSubscriber({
    name: subscriber.name,
    kind: subscriber.kind,
    position: () => checkpointStore.get(subscriber.name),
    claim: async ({ work }) => ({
      acquired: true,
      value: await work({
        get: () => checkpointStore.get(subscriber.name),
        compareAndSet: (expected, position) =>
          checkpointStore.compareAndSet(subscriber.name, expected, position),
      }),
    }),
    process: (events, _claim, span) => subscriber.process(events, span),
    ...(subscriber.handles === undefined ? {} : { handles: subscriber.handles }),
    ...(subscriber.readsToRoute === undefined ? {} : { readsToRoute: subscriber.readsToRoute }),
    logger,
    errorText,
    tracer,
  });
