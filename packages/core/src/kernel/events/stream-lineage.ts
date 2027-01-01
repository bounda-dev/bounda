import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { SnapshotStore } from "../../adapter/storage/snapshot-store.ts";
import { ConcurrencyError } from "../../contracts/errors.ts";
import { type StreamIdentity, streamId } from "../../contracts/event.ts";
import { everyAggregate } from "../aggregate/build-aggregates.ts";
import type { AggregateLineage, AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ProcessLineages } from "../process/build-processes.ts";
import { processAggregateType, processOfStream } from "../process/lifecycle.ts";

/**
 * The names of the streams of the app's aggregates and processes, current and retired, between
 * what the store keeps them under and what the app calls them now.
 */
export interface StreamNames {
  /**
   * Whether every name is its identity: no aggregate nor process was renamed.
   */
  readonly identical: boolean;
  /**
   * What a stream named `aggregateType`, by any name of its lineage, is stored under: the identity
   * of its aggregate, `process:<the aggregate's identity>.<the process key's identity>` for a
   * process's; a name of no lineage as it is.
   */
  stored(aggregateType: string): string;
  /**
   * What a stream stored under `aggregateType`, or named by any name of its lineage, is called
   * now: the name of its aggregate or process, current or retired; a name of no lineage as it is.
   */
  current(aggregateType: string): string;
  /**
   * Whether a stream named `aggregateType`, by any name, is of an aggregate or a process of the
   * app, `retired` when it or its aggregate is: `null` when no lineage names it, as the runtime's
   * own.
   */
  ownerOf(aggregateType: string): { readonly retired: boolean } | null;
}

export interface StreamNamesOfArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName" | "retiredAggregates">;
  readonly processes: ProcessLineages;
}

export interface StreamNamesOfFunction {
  (args: StreamNamesOfArgs): StreamNames;
}

interface Named {
  readonly name: string;
  readonly identity: string;
  readonly retired: boolean;
}

// Each by every name of its lineage, its own name winning over another's former one, which boot
// refuses anyway.
const byEveryName = <T extends { readonly formerly: readonly string[] }>(
  all: readonly T[],
  keyOf: (one: T) => string,
  identityOf: (one: T) => string,
  retired: ReadonlySet<T>,
): ReadonlyMap<string, Named> => {
  const of = (one: T): Named => ({
    name: keyOf(one),
    identity: identityOf(one),
    retired: retired.has(one),
  });
  return new Map([
    ...all.flatMap((one) =>
      [identityOf(one), ...one.formerly].map((name) => [name, of(one)] as const),
    ),
    ...all.map((one) => [keyOf(one), of(one)] as const),
  ]);
};

export const streamNamesOf: StreamNamesOfFunction = ({ aggregates, processes }) => {
  const owners: readonly AggregateLineage[] = [
    ...everyAggregate(aggregates),
    ...aggregates.retiredAggregates,
  ];
  const steps = [...processes.all, ...processes.retired];
  const aggregateOf = byEveryName(
    owners,
    ({ name }) => name,
    ({ identity }) => identity,
    new Set(aggregates.retiredAggregates),
  );
  // By the identity of their aggregate, the processes by every key of their lineage.
  const keys = new Map<string, ReadonlyMap<string, Named>>();
  for (const identity of new Set(owners.map((owner) => owner.identity))) {
    const own = steps.filter((step) => aggregateOf.get(step.aggregate)?.identity === identity);
    keys.set(
      identity,
      byEveryName(
        own,
        ({ key }) => key,
        (step) => step.identity.slice(step.identity.indexOf(".") + 1),
        new Set(processes.retired),
      ),
    );
  }
  // The aggregate a stream is of, and for a process's the process too, by any of their names.
  const ownersOf = (
    aggregateType: string,
  ): {
    readonly aggregate?: Named | undefined;
    readonly step?: Named | undefined;
    readonly key?: string;
  } => {
    const process = processOfStream(aggregateType);
    if (process === null) return { aggregate: aggregateOf.get(aggregateType) };
    const dot = process.indexOf(".");
    const aggregate = dot < 0 ? undefined : aggregateOf.get(process.slice(0, dot));
    if (aggregate === undefined) return {};
    const key = process.slice(dot + 1);
    return { aggregate, step: keys.get(aggregate.identity)?.get(key), key };
  };
  const named = (aggregateType: string, side: "name" | "identity"): string => {
    const { aggregate, step, key } = ownersOf(aggregateType);
    if (aggregate === undefined) return aggregateType;
    if (key === undefined) return aggregate[side];
    return processAggregateType(`${aggregate[side]}.${step?.[side] ?? key}`);
  };
  return {
    identical: [...owners, ...steps].every(
      ({ name, identity, formerly }) => name === identity && formerly.length === 0,
    ),
    stored: (aggregateType) => named(aggregateType, "identity"),
    current: (aggregateType) => named(aggregateType, "name"),
    ownerOf: (aggregateType) => {
      const { aggregate, step, key } = ownersOf(aggregateType);
      if (aggregate === undefined) return null;
      if (key === undefined) return { retired: aggregate.retired };
      // Every process of a retired aggregate is retired with it.
      if (aggregate.retired) return { retired: true };
      return step === undefined ? null : { retired: step.retired };
    },
  };
};

const named = <T extends { readonly aggregateType: string }>(
  value: T,
  name: (aggregateType: string) => string,
): T => {
  const aggregateType = name(value.aggregateType);
  return aggregateType === value.aggregateType ? value : { ...value, aggregateType };
};

// The store's error for the stream as the app names it: what reads above the store never sees
// the name it is stored under.
const renamed = (
  error: unknown,
  args: StreamIdentity & { readonly expectedVersion: number },
): unknown => {
  if (!(error instanceof ConcurrencyError) || error.streamId === streamId(args)) return error;
  if (error instanceof ForgottenSinceLoadError) {
    return new ForgottenSinceLoadError(args, error.personId);
  }
  if (error.constructor !== ConcurrencyError) return error;
  return new ConcurrencyError({
    streamId: streamId(args),
    expectedVersion: error.expectedVersion,
    actualVersion: error.actualVersion,
  });
};

type Appended = Map<string, StreamIdentity & { readonly expectedVersion: number }>;

const lineageEventStore = (
  eventStore: EventStore,
  names: StreamNames,
  appended?: Appended,
): EventStore => {
  const stored = <T extends { readonly aggregateType: string }>(value: T): T =>
    named(value, names.stored);
  const current = <T extends { readonly aggregateType: string }>(value: T): T =>
    named(value, names.current);
  return {
    append: async (args) => {
      appended?.set(streamId(stored(args)), current(args));
      try {
        const result = await eventStore.append({
          ...stored(args),
          events: args.events.map(stored),
        });
        return { ...result, events: result.events.map(current) };
      } catch (error) {
        throw renamed(error, current(args));
      }
    },
    load: async (args) => {
      const result = await eventStore.load(stored(args));
      return { ...result, events: result.events.map(current) };
    },
    readOne: async (args) => {
      const event = await eventStore.readOne(stored(args));
      return event === null ? null : current(event);
    },
    readAll: async ({ skip, ...args }) =>
      (
        await eventStore.readAll(
          skip === undefined ? args : { ...args, skip: { ...skip, kinds: skip.kinds.map(stored) } },
        )
      ).map(current),
    readByPerson: async (args) => (await eventStore.readByPerson(args)).map(current),
    firstPositions: (persons) => eventStore.firstPositions(persons),
    loadMany: async (args) =>
      new Map(
        [...(await eventStore.loadMany(stored(args)))].map(([id, events]) => [
          id,
          events.map(current),
        ]),
      ),
    lastPosition: () => eventStore.lastPosition(),
    types: async () => (await eventStore.types()).map(current),
    recordMarks: (args) => eventStore.recordMarks({ ...args, marks: args.marks.map(stored) }),
    marksOf: async (args) =>
      (await eventStore.marksOf(args === undefined ? undefined : stored(args))).map(current),
    recordSealed: (args) => eventStore.recordSealed({ ...args, sets: args.sets.map(stored) }),
    // The lineages themselves are kept under identities, and read by what resolves them.
    lineageNames: () => eventStore.lineageNames(),
    recordLineage: (args) => eventStore.recordLineage(args),
    reseal: (events) => eventStore.reseal(events),
  };
};

const lineageSnapshotStore = (snapshots: SnapshotStore, names: StreamNames): SnapshotStore => ({
  get: async (stream) => {
    const snapshot = await snapshots.get(named(stream, names.stored));
    return snapshot === null ? null : named(snapshot, names.current);
  },
  put: (snapshot) => snapshots.put(named(snapshot, names.stored)),
  remove: (stream) => snapshots.remove(named(stream, names.stored)),
  forget: (person, keep) => snapshots.forget(person, keep),
  clear: () => snapshots.clear(),
});

export interface WithStreamNamesFunction {
  <Aggregates extends Pick<AggregatesRuntime, "storedStream">>(
    aggregates: Aggregates,
    names: Pick<StreamNames, "stored">,
  ): Aggregates;
}

/**
 * The aggregates with the names `withLineage` keeps their streams under: what reads or writes a
 * sealed value of a storage that goes through it takes these.
 */
export const withStreamNames: WithStreamNamesFunction = (aggregates, names) => ({
  ...aggregates,
  storedStream: names.stored,
});

export interface WithLineageArgs {
  readonly storage: Storage;
  readonly names: StreamNames;
}

export interface WithLineageFunction {
  (args: WithLineageArgs): Storage;
}

/**
 * The storage whose event and snapshot stores, those of every transaction and of `forgotten()`
 * too, keep each stream, snapshot, catalogue entry and set of marks under the identity of its
 * aggregate's or process's lineage, and hand out every one under its name now: an append under
 * any name of a lineage lands in the one stream, which old code running beside a rename writes
 * too, so the store's own check of the head serialises them. Nothing above it sees a name but the
 * current one; the lineages themselves stay as stored. The storage as given when nothing was
 * renamed.
 */
export const withLineage: WithLineageFunction = ({ storage, names }) => {
  if (names.identical) return storage;
  const within = (transaction: StorageTransaction, appended: Appended): StorageTransaction => ({
    ...transaction,
    eventStore: lineageEventStore(transaction.eventStore, names, appended),
    snapshotStore: lineageSnapshotStore(transaction.snapshotStore, names),
  });
  return {
    ...storage,
    eventStore: lineageEventStore(storage.eventStore, names),
    snapshotStore: lineageSnapshotStore(storage.snapshotStore, names),
    forgotten: () => withLineage({ storage: storage.forgotten(), names }),
    transact: async (work) => {
      // A store may check the heads of a transaction's streams only at its commit, as memory
      // does, past the append that named the stream.
      const appended: Appended = new Map();
      try {
        return await storage.transact((transaction) => work(within(transaction, appended)));
      } catch (error) {
        const args = error instanceof ConcurrencyError ? appended.get(error.streamId) : undefined;
        throw args === undefined ? error : renamed(error, args);
      }
    },
  };
};
