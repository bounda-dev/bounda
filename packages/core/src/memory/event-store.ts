import { widenedHolds, withSealed } from "../adapter/sql/event-marks.ts";
import { kindsOfEvents } from "../adapter/sql/event-types.ts";
import { codePointOrder } from "../adapter/sql/order.ts";
import { holdsResealedFrom } from "../adapter/sql/resealed-from.ts";
import {
  type CheckAppendArgs,
  checkAppend,
  checkAppendedEvents,
} from "../adapter/storage/append-checks.ts";
import type {
  AppendArgs,
  AppendResult,
  EventStore,
  LineageName,
  RecordedPersonalMarks,
  RecordLineageArgs,
  RecordMarksArgs,
  RecordSealedArgs,
  ResealedEvent,
  StoredEventType,
  StoredEventTypeMarks,
} from "../adapter/storage/event-store.ts";
import { ConcurrencyError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { streamId } from "../contracts/event.ts";
import { jsonCopy, toJson } from "./json-copy.ts";

/**
 * How an append reads the keys and restrictions of the persons it names, at once.
 */
export type MemoryAppendChecks = Omit<CheckAppendArgs, "args">;

export interface CreateMemoryEventStoreArgs {
  // Receives the last position readers can see.
  readonly onAppend?: (position: number) => void;
  // Without them an append checks no person.
  readonly checks?: MemoryAppendChecks;
}

/**
 * A batch to append whose events may already hold their positions, reserved while they were
 * staged; an event at 0, or a batch without `positions`, takes the next one when written.
 */
export interface PositionedAppendArgs extends AppendArgs {
  readonly positions?: readonly number[];
}

/**
 * What a transaction writes at its commit: its batches, then what it reseals, the marks it
 * records, what it records sealed and the names of its lineages, each as the method named alike
 * writes it.
 */
export interface MemoryCommitArgs {
  readonly batches: readonly PositionedAppendArgs[];
  readonly reseals?: readonly ResealedEvent[];
  readonly markings?: readonly RecordMarksArgs[];
  readonly sealings?: readonly RecordSealedArgs[];
  readonly lineages?: readonly RecordLineageArgs[];
}

export interface MemoryEventStore extends EventStore {
  /**
   * Writes all of it, or nothing when any of it is refused, and readers see none of it before
   * all of it, as a database commits a transaction.
   */
  commit(args: MemoryCommitArgs): Promise<readonly AppendResult[]>;
  /**
   * Takes the next position for an event a transaction stages. Readers stop short of it until
   * the transaction writes it with `commit` or gives it back with `release`, so an event
   * written meanwhile at a later position never overtakes it.
   */
  reserve(): number;
  /**
   * Gives back positions a transaction reserved and will not write: the log's tail moves back
   * before them, and whatever is left among written events becomes a gap readers skip, as a
   * rolled-back sequence leaves on PostgreSQL.
   */
  release(positions: readonly number[]): void;
  /**
   * Every event as kept, payload and metadata as JSON text, in position order.
   */
  rows(): readonly object[];
  /**
   * The catalogue of event types, each kind a row named as the SQL stores name its columns.
   */
  kindRows(): readonly object[];
  /**
   * The marks event types had, each set a row named as the SQL stores name its columns, in the
   * order they were recorded.
   */
  markRows(): readonly object[];
  /**
   * The names of lineages, each a row named as the SQL stores name its columns.
   */
  lineageRows(): readonly object[];
}

export interface CreateMemoryEventStoreFunction {
  (args?: CreateMemoryEventStoreArgs): MemoryEventStore;
}

// An event as a SQL store keeps it: payload and metadata as JSON text, so each read is a fresh
// copy and holds what JSON holds, as the SQL stores hand them out.
interface Kept extends Omit<StoredEvent, "payload" | "metadata"> {
  readonly payload: string;
  readonly metadata: string;
}

const keep = ({ payload, metadata, ...rest }: StoredEvent): Kept => ({
  ...rest,
  payload: toJson(payload),
  metadata: toJson(metadata),
});

// An event the runtime did not write: what opens a stream, by the rule `kindsOfEvents` follows.
const ownedByApp = (event: Kept): boolean =>
  (JSON.parse(event.metadata) as StoredEvent["metadata"]).system !== true;

const restore = ({ payload, metadata, ...rest }: Kept): StoredEvent => ({
  ...rest,
  payload: JSON.parse(payload),
  metadata: JSON.parse(metadata),
});

const parsedMarks = (json: string | null): RecordedPersonalMarks | null =>
  json === null ? null : (JSON.parse(json) as RecordedPersonalMarks);

export const createMemoryEventStore: CreateMemoryEventStoreFunction = ({
  onAppend,
  checks,
} = {}) => {
  const streams = new Map<string, Kept[]>();
  const log = new Map<number, Kept>();
  // The positions of each person's events, in the order they were written.
  const persons = new Map<string, number[]>();
  const gaps = new Set<number>();
  // The catalogue of event types, keyed by all three fields, written with the events of each kind.
  const kinds = new Map<string, StoredEventType>();
  const record = (
    aggregateType: string,
    type: string,
    schemaVersion: number,
    opened: boolean,
  ): void => {
    const key = JSON.stringify([aggregateType, type, schemaVersion]);
    kinds.set(key, {
      aggregateType,
      type,
      schemaVersion,
      opened: opened || kinds.get(key)?.opened === true,
    });
  };
  // The marks of event types, keyed by aggregate type, type and fingerprint, as JSON text so each
  // read is a fresh copy; a `Map` keeps them in the order recorded.
  const marks = new Map<
    string,
    Omit<StoredEventTypeMarks, "marks"> & { readonly marks: string | null }
  >();
  // The names of lineages, keyed by kind, scope and name.
  const lineage = new Map<string, LineageName>();
  let reserved = 0;
  // Every position up to here is written or a gap: what readers see.
  let watermark = 0;

  const advance = (): void => {
    const before = watermark;
    while (log.has(watermark + 1) || gaps.delete(watermark + 1)) watermark += 1;
    if (watermark > before) onAppend?.(watermark);
  };

  const reserve = (): number => {
    reserved += 1;
    return reserved;
  };

  // Each `prepare` checks and copies what it is given and answers the write, which nothing
  // refuses: a commit refused is refused before it writes anything.
  const prepareAppends = (
    batches: readonly PositionedAppendArgs[],
  ): (() => readonly AppendResult[]) => {
    const versions = new Map<string, number>();
    for (const batch of batches) {
      checkAppendedEvents(batch);
      const { aggregateType, aggregateId, expectedVersion, events } = batch;
      const key = streamId({ aggregateType, aggregateId });
      const actualVersion = versions.get(key) ?? streams.get(key)?.length ?? 0;
      if (actualVersion !== expectedVersion) {
        throw new ConcurrencyError({ streamId: key, expectedVersion, actualVersion });
      }
      if (checks !== undefined) checkAppend({ args: batch, ...checks });
      versions.set(key, actualVersion + events.length);
    }
    // Every batch is kept before any is written, so one that JSON refuses appends nothing.
    const prepared = batches.map(
      ({ aggregateType, aggregateId, expectedVersion, events, positions }) => ({
        key: streamId({ aggregateType, aggregateId }),
        expectedVersion,
        events,
        positions,
        kept: events.map((event) => keep({ ...event, position: 0 })),
      }),
    );
    return () =>
      prepared.map(({ key, expectedVersion, events, positions, kept }) => {
        const written = kept.map((event, index) => ({
          ...event,
          position: positions?.[index] || reserve(),
        }));
        const held = (streams.get(key) ?? []).some(ownedByApp);
        streams.set(key, [...(streams.get(key) ?? []), ...written]);
        for (const kind of kindsOfEvents(events, held)) {
          record(kind.aggregateType, kind.type, kind.schemaVersion, kind.opened);
        }
        for (const event of written) {
          log.set(event.position, event);
          if (event.person !== null) {
            persons.set(event.person, [...(persons.get(event.person) ?? []), event.position]);
          }
        }
        return {
          version: expectedVersion + written.length,
          events: events.map((event, index) => ({
            ...event,
            position: written[index]?.position ?? 0,
          })),
        };
      });
  };

  const prepareReseals = (events: readonly ResealedEvent[]): (() => readonly number[]) => {
    // What is written checks a JSON copy of `from`, which nothing makes it refuse.
    const kept = events.map(({ from, ...resealed }) => ({
      resealed: from === undefined ? resealed : { ...resealed, from: jsonCopy(from) },
      payload: toJson(resealed.payload),
    }));
    return () => {
      const left: number[] = [];
      for (const { resealed, payload } of kept) {
        const { position, person, schemaVersion } = resealed;
        const event = log.get(position);
        if (event === undefined || !holdsResealedFrom(restore(event), resealed)) {
          left.push(position);
          continue;
        }
        const metadata =
          schemaVersion === undefined
            ? event.metadata
            : toJson({ ...(JSON.parse(event.metadata) as object), schemaVersion });
        if (schemaVersion !== undefined) {
          const opened =
            event.version === 1 ||
            (ownedByApp(event) &&
              !(streams.get(streamId(event)) ?? []).some(
                (earlier) => earlier.version < event.version && ownedByApp(earlier),
              ));
          record(event.aggregateType, event.type, schemaVersion, opened);
        }
        const written: Kept = { ...event, payload, person, metadata };
        log.set(position, written);
        const key = streamId(event);
        streams.set(
          key,
          (streams.get(key) ?? []).map((held) => (held.position === position ? written : held)),
        );
        if (event.person !== null) {
          persons.set(
            event.person,
            (persons.get(event.person) ?? []).filter((at) => at !== position),
          );
        }
        if (person !== null) persons.set(person, [...(persons.get(person) ?? []), position]);
      }
      return left;
    };
  };

  const prepareMarks = ({ marks: sets, at }: RecordMarksArgs): (() => void) => {
    const kept = sets.map((set) => ({
      ...set,
      marks: set.marks === null ? null : toJson(set.marks),
      begins: set.begins === true,
      firstSeenAt: at,
      sealedThrough: null,
    }));
    const sorted = [...kept].sort(
      (a, b) =>
        codePointOrder(a.aggregateType, b.aggregateType) ||
        codePointOrder(a.type, b.type) ||
        codePointOrder(a.fingerprint, b.fingerprint),
    );
    return () => {
      for (const set of sorted) {
        const key = JSON.stringify([set.aggregateType, set.type, set.fingerprint]);
        const held = marks.get(key);
        if (held === undefined) {
          marks.set(key, set);
          continue;
        }
        const widened = widenedHolds(parsedMarks(held.marks), parsedMarks(set.marks));
        marks.set(key, {
          ...held,
          begins: held.begins || set.begins,
          ...(widened === null ? {} : { marks: toJson(widened) }),
        });
      }
    };
  };

  const recordSealed = (args: RecordSealedArgs): void => {
    const sealed = withSealed(
      [...marks.entries()].map(([key, set]) => ({ ...set, key })),
      args,
    );
    for (const { key, ...set } of sealed) marks.set(key, set);
  };

  const recordLineage = ({ names }: RecordLineageArgs): void => {
    for (const { kind, scope, name, identity, role } of names) {
      lineage.set(JSON.stringify([kind, scope, name]), { kind, scope, name, identity, role });
    }
  };

  const commit = async ({
    batches,
    reseals = [],
    markings = [],
    sealings = [],
    lineages = [],
  }: MemoryCommitArgs): Promise<readonly AppendResult[]> => {
    const append = prepareAppends(batches);
    const reseal = prepareReseals(reseals);
    const markAll = markings.map(prepareMarks);
    const results = append();
    reseal();
    for (const mark of markAll) mark();
    for (const sealed of sealings) recordSealed(sealed);
    for (const names of lineages) recordLineage(names);
    advance();
    return results;
  };

  return {
    commit,
    rows: () => [...log.values()].sort((a, b) => a.position - b.position),
    kindRows: () =>
      [...kinds.values()].map(({ aggregateType, type, schemaVersion, opened }) => ({
        aggregate_type: aggregateType,
        type,
        schema_version: schemaVersion,
        opened,
      })),
    markRows: () =>
      [...marks.values()].map(
        (
          { aggregateType, type, fingerprint, marks: set, firstSeenAt, sealedThrough, begins },
          index,
        ) => ({
          aggregate_type: aggregateType,
          type,
          fingerprint,
          marks: set,
          seq: index + 1,
          first_seen_at: firstSeenAt,
          sealed_through: sealedThrough,
          begins,
        }),
      ),
    lineageRows: () => [...lineage.values()].map((name) => ({ ...name })),
    append: async (args) => (await commit({ batches: [args] }))[0] as AppendResult,
    reserve,
    release: (positions) => {
      for (const position of [...positions].sort((a, b) => b - a)) {
        if (position === reserved) reserved -= 1;
        else gaps.add(position);
      }
      advance();
    },
    load: async ({ aggregateType, aggregateId, fromVersion = 1, toVersion = Infinity }) => {
      const stream = streams.get(streamId({ aggregateType, aggregateId })) ?? [];
      return {
        events: stream
          .filter((event) => event.version >= fromVersion && event.version <= toVersion)
          .map(restore),
        version: stream.length,
      };
    },
    readOne: async ({ aggregateType, aggregateId, eventId }) => {
      const kept = streams
        .get(streamId({ aggregateType, aggregateId }))
        ?.find((event) => event.id === eventId);
      return kept === undefined ? null : restore(kept);
    },
    readAll: async ({ afterPosition, limit, skip }) => {
      const events: StoredEvent[] = [];
      const end = Math.min(watermark, skip?.through ?? watermark);
      const skipped = (kept: Kept): boolean =>
        skip?.kinds.some(
          ({ aggregateType, type }) => aggregateType === kept.aggregateType && type === kept.type,
        ) ?? false;
      for (let at = afterPosition + 1; at <= end && events.length < limit; at += 1) {
        const kept = log.get(at);
        if (kept !== undefined && !skipped(kept)) events.push(restore(kept));
      }
      return events;
    },
    readByPerson: async ({ person, afterPosition, limit }) =>
      (persons.get(person) ?? [])
        .filter((position) => position > afterPosition && position <= watermark)
        .sort((a, b) => a - b)
        .slice(0, limit)
        .map((position) => restore(log.get(position) as Kept)),
    firstPositions: async (asked) => {
      const first = new Map<string, number>();
      for (const person of new Set(asked)) {
        const positions = persons.get(person);
        if (positions === undefined) continue;
        const visible = positions.filter((position) => position <= watermark);
        if (visible.length > 0)
          first.set(
            person,
            visible.reduce((a, b) => Math.min(a, b)),
          );
      }
      return first;
    },
    loadMany: async ({ aggregateType, aggregateIds }) => {
      const loaded = new Map<string, readonly StoredEvent[]>();
      for (const aggregateId of new Set(aggregateIds)) {
        const stream = streams.get(streamId({ aggregateType, aggregateId })) ?? [];
        if (stream.length > 0) loaded.set(aggregateId, stream.map(restore));
      }
      return loaded;
    },
    lastPosition: async () => watermark,
    reseal: async (events) => prepareReseals(events)(),
    recordMarks: async (args) => prepareMarks(args)(),
    recordSealed: async (args) => recordSealed(args),
    recordLineage: async (args) => recordLineage(args),
    types: async () => [...kinds.values()],
    marksOf: async (of) =>
      [...marks.values()]
        .filter(
          (set) =>
            of === undefined || (set.aggregateType === of.aggregateType && set.type === of.type),
        )
        .map((set) => ({ ...set, marks: set.marks === null ? null : JSON.parse(set.marks) })),
    lineageNames: async () => [...lineage.values()].map((name) => ({ ...name })),
  };
};
