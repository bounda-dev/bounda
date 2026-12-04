import type { Attributes } from "@opentelemetry/api";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { SnapshotStore } from "../../adapter/storage/snapshot-store.ts";
import { SnapshotError } from "../../contracts/errors.ts";
import type { StreamIdentity } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { stampFence } from "../personal-data/fences.ts";
import { personsOf } from "../personal-data/persons.ts";
import type { StoredMarks } from "../personal-data/stored-marks.ts";
import { ATTRIBUTES, METRICS, meter } from "../telemetry.ts";
import { type FoldedState, foldState } from "./fold-state.ts";
import type { AggregateRuntime } from "./runtime.ts";
import { deserializeFold, foldsEqual } from "./snapshot-codec.ts";

export interface LoadAggregateArgs {
  readonly aggregate: AggregateRuntime;
  readonly aggregateId: string;
  /**
   * The store to read from: the storage's, or a unit of work's with the events it staged.
   */
  readonly eventStore: EventStore;
}

export interface LoadedAggregate {
  readonly folded: FoldedState;
  /**
   * The stream's head, system events included: what an append expects.
   */
  readonly version: number;
  /**
   * Whose personal fields went into the state, and under which key, as a snapshot of it records
   * them.
   */
  readonly persons: readonly KeyedPerson[];
  /**
   * What the aggregate's snapshot was worth to this load; `null` when it takes none.
   */
  readonly snapshot: LoadedSnapshot | null;
  /**
   * The events folded into the state: after the snapshot when one was used, all of them otherwise.
   */
  readonly foldedEvents: number;
}

export interface LoadedSnapshot {
  readonly outcome: SnapshotOutcome;
  /**
   * The version the state was loaded from, when the snapshot was used.
   */
  readonly version: number | null;
}

/**
 * Loads an aggregate's state: from its snapshot when it takes them and the snapshot is valid,
 * from its first event otherwise. The loads of one aggregate share the verification sample.
 */
export interface AggregateLoader {
  load(args: LoadAggregateArgs): Promise<LoadedAggregate>;
}

export interface CreateAggregateLoaderArgs {
  readonly snapshotStore: SnapshotStore;
  /**
   * What the store recorded of the event types, as the start read it.
   */
  readonly storedMarks: Pick<StoredMarks, "begins">;
  readonly logger: Logger;
  /**
   * For an app from `createTestApp`: every load from a snapshot is checked, and one that folds
   * to a different state throws `SnapshotError` instead of being dropped.
   */
  readonly strict: boolean;
  /**
   * For an app whose ports tell recipients: the persons a snapshot names carry the head of the
   * stream taken before it was read, as what the event store opens does.
   */
  readonly fenced?: boolean;
}

export interface CreateAggregateLoaderFunction {
  (args: CreateAggregateLoaderArgs): AggregateLoader;
}

/**
 * What a snapshot was worth to a load, as `bounda.snapshots` counts them. `used` and `verified`
 * both loaded from it; only the second compared the result with the whole stream.
 */
export type SnapshotOutcome =
  | "missing"
  | "stale"
  | "unreadable"
  | "ahead"
  | "used"
  | "verified"
  | "mismatch";

/**
 * A snapshot is used only when its fingerprint is the aggregate's, it reads back and the stream
 * reaches its version; otherwise the stream is folded from its first event, and one that read
 * badly or is past the stream's head is dropped. A verified load folds the whole stream up to
 * the version it loaded, so an append landing in between does not count as a difference.
 */
export const createAggregateLoader: CreateAggregateLoaderFunction = ({
  snapshotStore,
  storedMarks,
  logger,
  strict,
  fenced = false,
}) => {
  const counter = meter().createCounter(METRICS.snapshots, {
    description: "Loads of an aggregate with snapshots, by what its snapshot was worth",
    unit: "{load}",
  });
  // Credit per aggregate, so the share `verify` asks for is met exactly, not on average.
  const credits = new Map<string, number>();
  const due = (aggregate: AggregateRuntime, verify: number): boolean => {
    if (strict) return true;
    const credit = (credits.get(aggregate.name) ?? 0) + verify;
    credits.set(aggregate.name, credit >= 1 ? credit - 1 : credit);
    return credit >= 1;
  };
  const folds = meter().createHistogram(METRICS.foldEvents, {
    description: "Events folded into an aggregate's state per load, by aggregate type",
    unit: "{event}",
  });
  // Counted before the work the outcome leads to, so a load that then fails is still counted.
  const count = (aggregate: AggregateRuntime, outcome: SnapshotOutcome): void => {
    counter.add(1, { [ATTRIBUTES.aggregateType]: aggregate.name, [ATTRIBUTES.outcome]: outcome });
  };
  const judged = (
    loaded: LoadedAggregate,
    outcome: SnapshotOutcome,
    version: number | null = null,
  ): LoadedAggregate => ({ ...loaded, snapshot: { outcome, version } });
  const fromStart = async (
    aggregate: AggregateRuntime,
    stream: StreamIdentity,
    eventStore: EventStore,
    through = Number.POSITIVE_INFINITY,
  ): Promise<LoadedAggregate> => {
    const loaded = await eventStore.load(stream);
    const events = loaded.events.filter((event) => event.version <= through);
    return {
      folded: foldState({ aggregate, storedMarks, events }),
      version: Math.min(loaded.version, through),
      persons: personsOf({ aggregate, events, opened: loaded.opened }),
      snapshot: null,
      foldedEvents: events.length,
    };
  };
  const dropped = async (
    aggregate: AggregateRuntime,
    stream: StreamIdentity,
    eventStore: EventStore,
    outcome: SnapshotOutcome,
    message: string,
    fields: Readonly<Record<string, unknown>>,
  ): Promise<LoadedAggregate> => {
    count(aggregate, outcome);
    logger.warn(message, { ...stream, ...fields });
    await snapshotStore.remove(stream);
    return judged(await fromStart(aggregate, stream, eventStore), outcome);
  };

  const load = async ({
    aggregate,
    aggregateId,
    eventStore,
  }: LoadAggregateArgs): Promise<LoadedAggregate> => {
    const stream = { aggregateType: aggregate.name, aggregateId };
    const settings = aggregate.snapshot;
    if (settings === null) return fromStart(aggregate, stream, eventStore);
    const fence = fenced ? await eventStore.lastPosition() : undefined;
    const snapshot = await snapshotStore.get(stream);
    if (snapshot !== null && fence !== undefined) stampFence(snapshot.persons, fence);
    if (snapshot === null) {
      count(aggregate, "missing");
      return judged(await fromStart(aggregate, stream, eventStore), "missing");
    }
    if (snapshot.fingerprint !== settings.fingerprint) {
      count(aggregate, "stale");
      return judged(await fromStart(aggregate, stream, eventStore), "stale");
    }
    let from: FoldedState;
    try {
      from = deserializeFold(snapshot.state);
    } catch (error) {
      return dropped(
        aggregate,
        stream,
        eventStore,
        "unreadable",
        "snapshot could not be read; the stream is folded from its first event",
        { version: snapshot.version, error },
      );
    }
    const loaded = await eventStore.load({ ...stream, fromVersion: snapshot.version + 1 });
    if (loaded.version < snapshot.version) {
      return dropped(
        aggregate,
        stream,
        eventStore,
        "ahead",
        "snapshot is past the stream's head; the stream is folded from its first event",
        { version: snapshot.version, head: loaded.version },
      );
    }
    const folded = foldState({ aggregate, storedMarks, events: loaded.events, from });
    const persons = personsOf({
      aggregate,
      events: loaded.events,
      opened: loaded.opened,
      from: snapshot.persons,
    });
    const used: LoadedAggregate = {
      folded,
      version: loaded.version,
      persons,
      snapshot: null,
      foldedEvents: loaded.events.length,
    };
    if (!due(aggregate, settings.verify)) {
      count(aggregate, "used");
      return judged(used, "used", snapshot.version);
    }
    const whole = await fromStart(aggregate, stream, eventStore, loaded.version);
    if (foldsEqual(folded, whole.folded)) {
      count(aggregate, "verified");
      return judged(used, "verified", snapshot.version);
    }
    count(aggregate, "mismatch");
    const message = `Snapshot of ${aggregate.name}:${aggregateId} at version ${snapshot.version} folds to a state at version ${loaded.version} that differs from the stream's; the fold is not a function of the events alone`;
    if (strict) throw new SnapshotError(message);
    logger.error("snapshot folds to a state that differs from the stream; dropped", {
      ...stream,
      version: snapshot.version,
      head: loaded.version,
    });
    await snapshotStore.remove(stream);
    return judged(whole, "mismatch");
  };

  return {
    load: async (args) => {
      const loaded = await load(args);
      folds.record(loaded.foldedEvents, { [ATTRIBUTES.aggregateType]: args.aggregate.name });
      return loaded;
    },
  };
};

export interface LoadAttributesFunction {
  (loaded: LoadedAggregate): Attributes;
}

/**
 * How a command loaded its aggregate, for its span.
 */
export const loadAttributes: LoadAttributesFunction = ({ version, snapshot, foldedEvents }) => ({
  [ATTRIBUTES.aggregateVersion]: version,
  [ATTRIBUTES.foldEvents]: foldedEvents,
  ...(snapshot === null ? {} : { [ATTRIBUTES.snapshotOutcome]: snapshot.outcome }),
  ...(snapshot === null || snapshot.version === null
    ? {}
    : { [ATTRIBUTES.snapshotVersion]: snapshot.version }),
});
