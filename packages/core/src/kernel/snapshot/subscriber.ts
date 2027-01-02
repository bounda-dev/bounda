import type { Storage } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { SnapshotStore } from "../../adapter/storage/snapshot-store.ts";
import { SnapshotError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregateLoader } from "../aggregate/load-aggregate.ts";
import type {
  AggregateRuntime,
  AggregateSnapshotRuntime,
  AggregatesRuntime,
} from "../aggregate/runtime.ts";
import { serializeFold } from "../aggregate/snapshot-codec.ts";
import type { Subscriber } from "../dispatch/delivery.ts";
import {
  headBefore,
  RedactedSinceReadError,
  refuseRedactedStates,
  stateReadOf,
} from "../personal-data/redacted-states.ts";
import { errorDetails } from "../shared/retry.ts";
import { ATTRIBUTES, SPAN_EVENTS } from "../telemetry.ts";

export interface SnapshottedAggregate extends AggregateRuntime {
  readonly snapshot: AggregateSnapshotRuntime;
}

export interface TakesSnapshotsFunction {
  (aggregate: AggregateRuntime): aggregate is SnapshottedAggregate;
}

export const takesSnapshots: TakesSnapshotsFunction = (
  aggregate,
): aggregate is SnapshottedAggregate => aggregate.snapshot !== null;

export interface SnapshotSubscriberNameFunction {
  (aggregate: string): string;
}

const SNAPSHOT_SUBSCRIBER = "snapshot:";

const snapshotSubscriberName: SnapshotSubscriberNameFunction = (aggregate) =>
  `${SNAPSHOT_SUBSCRIBER}${aggregate}`;

export interface SubscriberNamedFunction {
  (
    aggregates: Pick<AggregatesRuntime, "byName">,
    subscriber: string,
    side: "name" | "identity",
  ): string;
}

// A subscriber as it is handed out, by `name`, or as its checkpoint and failures are kept, by
// `identity`: a snapshot subscriber, kept under its aggregate's identity, is handed out under the
// name the aggregate has now, whichever name of its lineage it is asked for by. Any other as it is.
export const subscriberNamed: SubscriberNamedFunction = (aggregates, subscriber, side) => {
  if (!subscriber.startsWith(SNAPSHOT_SUBSCRIBER)) return subscriber;
  const aggregate = aggregates.byName[subscriber.slice(SNAPSHOT_SUBSCRIBER.length)];
  return aggregate === undefined ? subscriber : snapshotSubscriberName(aggregate[side]);
};

interface NoteWrittenFunction {
  (aggregateId: string, version: number): void;
}

export interface CreateSnapshotSubscriberArgs {
  readonly aggregate: SnapshottedAggregate;
  readonly eventStore: EventStore;
  readonly snapshotStore: SnapshotStore;
  readonly transact: Storage["transact"];
  readonly loader: AggregateLoader;
  readonly logger: Logger;
  /**
   * For an app from `createTestApp`: a state that cannot be serialized throws `SnapshotError`
   * instead of being logged, and every `SnapshotError` the batch raises is reported before it
   * fails the batch, since the dispatcher only logs a failed batch.
   */
  readonly strict?: {
    onError(error: SnapshotError): void;
  };
}

export interface CreateSnapshotSubscriberFunction {
  (args: CreateSnapshotSubscriberArgs): Subscriber;
}

/**
 * Follows the global stream for one aggregate and writes a snapshot of every stream whose version
 * reached a multiple of `every` since its last valid one, at the head the load finds: the write is
 * outside any command and idempotent, so two instances taking the same batch do no harm. Only an
 * event at such a multiple gives it work, so it rests, writing nothing, between two. A state that
 * cannot be serialized is logged and tried again with the next batch the subscriber takes that holds
 * an event of that stream: one with an event at a multiple of `every`, of any stream, or a full one.
 */
export const createSnapshotSubscriber: CreateSnapshotSubscriberFunction = ({
  aggregate,
  eventStore,
  snapshotStore,
  transact,
  loader,
  logger,
  strict,
}) => {
  const { every, fingerprint } = aggregate.snapshot;

  const snapshot = async (aggregateId: string, noteWritten: NoteWrittenFunction): Promise<void> => {
    const stream = { aggregateType: aggregate.name, aggregateId };
    const head = await headBefore({ aggregate, eventStore });
    const { folded, version, persons } = await loader.load({ aggregate, aggregateId, eventStore });
    let state: string;
    try {
      state = serializeFold(folded);
    } catch (error) {
      if (strict !== undefined) {
        throw new SnapshotError(
          `State of ${aggregate.name}:${aggregateId} cannot be snapshotted: ${errorDetails(error).message}`,
          { cause: error },
        );
      }
      logger.error("aggregate state cannot be snapshotted", { ...stream, version, error });
      return;
    }
    const read = stateReadOf(head, persons);
    const taken = { ...stream, version, fingerprint, state, persons };
    if (read === null) await snapshotStore.put(taken);
    else {
      try {
        await transact(async (transaction) => {
          await refuseRedactedStates({ eventStore: transaction.eventStore, states: [read] });
          await transaction.snapshotStore.put(taken);
        });
      } catch (error) {
        // The redaction removed the snapshots of before it, which this one would bring back.
        if (error instanceof RedactedSinceReadError) return snapshot(aggregateId, noteWritten);
        throw error;
      }
    }
    noteWritten(aggregateId, version);
    logger.debug("snapshot written", { ...stream, version });
  };

  const process = async (
    heads: ReadonlyMap<string, number>,
    noteWritten: NoteWrittenFunction,
  ): Promise<void> => {
    for (const [aggregateId, head] of heads) {
      if (head < every) continue;
      const current = await snapshotStore.get({ aggregateType: aggregate.name, aggregateId });
      const since = current !== null && current.fingerprint === fingerprint ? current.version : 0;
      if (Math.floor(head / every) > Math.floor(since / every)) {
        await snapshot(aggregateId, noteWritten);
      }
    }
  };

  return {
    // Under the lineage's identity, so a rename keeps how far it read.
    name: snapshotSubscriberName(aggregate.identity),
    kind: "snapshot",
    handles: (event) => event.aggregateType === aggregate.name && event.version % every === 0,
    process: async (events, span) => {
      // Events of one stream come in version order, so the last one seen is its head.
      const heads = new Map<string, number>();
      for (const event of events) {
        if (event.aggregateType === aggregate.name) heads.set(event.aggregateId, event.version);
      }
      let highest = 0;
      const noteWritten: NoteWrittenFunction = (aggregateId, version) => {
        span.addEvent(SPAN_EVENTS.snapshotWritten, {
          [ATTRIBUTES.aggregateId]: aggregateId,
          [ATTRIBUTES.snapshotVersion]: version,
        });
        highest = Math.max(highest, version);
        span.setAttribute(ATTRIBUTES.snapshotVersion, highest);
      };
      try {
        await process(heads, noteWritten);
      } catch (error) {
        if (error instanceof SnapshotError) strict?.onError(error);
        throw error;
      }
      return events.length;
    },
  };
};
