import { ConcurrencyError } from "../contracts/errors.ts";
import { type StoredEvent, streamId } from "../contracts/event.ts";
import type { RestrictionBasis } from "../modules/personal-data.ts";
import { markSetsInOrder, withSealed } from "./sql/event-marks.ts";
import { kindsOfEvents, pendingEventTypes } from "./sql/event-types.ts";
import { holdsResealedFrom } from "./sql/resealed-from.ts";
import type {
  AppendArgs,
  EventStore,
  EventTypeMarks,
  LineageName,
  RecordLineageArgs,
  RecordMarksArgs,
  RecordSealedArgs,
  ResealedEvent,
  StoredEventTypeMarks,
} from "./storage/event-store.ts";
import { type KeyedPerson, keyedPersonId } from "./storage/personal-key-store.ts";

/**
 * An event store that keeps what is appended to it aside: `load` answers with the base store's
 * events plus the ones staged for that stream, `append` stages with the version the stream has
 * in that view, and `readOne`, `readAll`, `readByPerson`, `firstPositions`, `loadMany` and
 * `lastPosition` read the base store alone, since staged events are not written yet, nor are the
 * events `reseal` stages. `types` adds to the base store's the kinds staged, as a transaction's
 * catalogue holds the kinds it wrote, and `marksOf` adds to the base store's sets those
 * `recordMarks` staged that it holds none of, after them, every set as `recordSealed` staged
 * leaves it, and `lineageNames` gives each name `recordLineage` staged as staged last, over the base
 * store's. `batches` hands out what to append at commit, one batch per stream, each expecting the
 * version the stream had in the base store when the view first met it, `reseals` what to write
 * again after, `markings` the marks to record, `sealings` what to record sealed and `lineages` the
 * names of lineages to record, after them.
 */
export interface StagedEventStore extends EventStore {
  batches(): readonly StagedBatch[];
  reseals(): readonly ResealedEvent[];
  markings(): readonly RecordMarksArgs[];
  sealings(): readonly RecordSealedArgs[];
  lineages(): readonly RecordLineageArgs[];
}

/**
 * A batch to append at commit, with the position each of its events was staged with: what
 * `nextPosition` gave, or 0.
 */
export interface StagedBatch extends AppendArgs {
  readonly positions: readonly number[];
  readonly persons: readonly KeyedPerson[];
  readonly touches: readonly string[];
  readonly seals: readonly KeyedPerson[];
}

export interface CreateStagedEventStoreArgs {
  /**
   * Reserves the position a staged event will have once committed, for a base store that can
   * hold one; without it, staged events answer with position 0.
   */
  readonly nextPosition?: () => number;
}

export interface CreateStagedEventStoreFunction {
  (base: EventStore, args?: CreateStagedEventStoreArgs): StagedEventStore;
}

const markSetKey = ({ aggregateType, type, fingerprint }: EventTypeMarks): string =>
  JSON.stringify([aggregateType, type, fingerprint]);

const lineageKey = ({ kind, scope, name }: LineageName): string =>
  JSON.stringify([kind, scope, name]);

interface StagedStream {
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly base: number;
  readonly events: StoredEvent[];
  readonly persons: Map<string, KeyedPerson>;
  readonly touches: Set<string>;
  readonly seals: Map<string, KeyedPerson>;
  readonly moved: NonNullable<AppendArgs["moved"]>[number][];
  // What every append to the stream named alike; `null` once two named differently, so none
  // carries over to an append that named none.
  basis: RestrictionBasis | null | undefined;
}

export const createStagedEventStore: CreateStagedEventStoreFunction = (
  base,
  { nextPosition = () => 0 } = {},
) => {
  const streams = new Map<string, StagedStream>();
  const resealed: ResealedEvent[] = [];
  const marked: RecordMarksArgs[] = [];
  const sealed: RecordSealedArgs[] = [];
  const lineaged: RecordLineageArgs[] = [];

  const stagedFor = async (aggregateType: string, aggregateId: string): Promise<StagedStream> => {
    const key = streamId({ aggregateType, aggregateId });
    const existing = streams.get(key);
    if (existing !== undefined) return existing;
    // Only the version is wanted: from past any head, a load reads no event and the SQL stores
    // count instead of scanning.
    const { version } = await base.load({
      aggregateType,
      aggregateId,
      fromVersion: Number.MAX_SAFE_INTEGER,
    });
    const created = {
      aggregateType,
      aggregateId,
      base: version,
      events: [],
      persons: new Map<string, KeyedPerson>(),
      touches: new Set<string>(),
      seals: new Map<string, KeyedPerson>(),
      moved: [],
      basis: undefined,
    };
    streams.set(key, created);
    return created;
  };

  // Whether the base store holds an event of the stream the runtime did not write, before
  // `version`.
  const heldBefore = async (
    { aggregateType, aggregateId }: Pick<StoredEvent, "aggregateType" | "aggregateId">,
    version: number,
  ): Promise<boolean> =>
    version > 1 &&
    (await base.load({ aggregateType, aggregateId, toVersion: version - 1 })).events.some(
      (event) => !event.metadata.system,
    );

  return {
    load: async (args) => {
      const { aggregateType, aggregateId, fromVersion = 1, toVersion = Infinity } = args;
      // Spread, so whatever else the reader asks of the store below reaches it.
      const { toVersion: _toVersion, ...asked } = args;
      const stored = await base.load({
        ...asked,
        fromVersion,
        ...(toVersion === Infinity ? {} : { toVersion }),
      });
      const key = streamId({ aggregateType, aggregateId });
      const staged =
        streams.get(key) ??
        (() => {
          const created = {
            aggregateType,
            aggregateId,
            base: stored.version,
            events: [],
            persons: new Map<string, KeyedPerson>(),
            touches: new Set<string>(),
            seals: new Map<string, KeyedPerson>(),
            moved: [],
            basis: undefined,
          } as StagedStream;
          streams.set(key, created);
          return created;
        })();
      return {
        events: [
          ...stored.events.filter((event) => event.version <= staged.base),
          ...staged.events.filter(
            (event) => event.version >= fromVersion && event.version <= toVersion,
          ),
        ],
        version: staged.base + staged.events.length,
        ...(stored.opened === undefined ? {} : { opened: stored.opened }),
      };
    },
    append: async ({
      aggregateType,
      aggregateId,
      expectedVersion,
      events,
      persons = [],
      touches = [],
      seals = [],
      moved = [],
      basis,
    }) => {
      const staged = await stagedFor(aggregateType, aggregateId);
      const actualVersion = staged.base + staged.events.length;
      if (actualVersion !== expectedVersion) {
        throw new ConcurrencyError({
          streamId: streamId({ aggregateType, aggregateId }),
          expectedVersion,
          actualVersion,
        });
      }
      const stored = events.map((event) => ({ ...event, position: nextPosition() }));
      staged.events.push(...stored);
      for (const held of persons) {
        staged.persons.set(keyedPersonId(held), held);
      }
      for (const person of touches) staged.touches.add(person);
      for (const held of seals) staged.seals.set(keyedPersonId(held), held);
      staged.moved.push(...moved);
      const named = basis ?? null;
      staged.basis =
        staged.events.length === stored.length || staged.basis === named ? named : null;
      return { version: actualVersion + stored.length, events: stored };
    },
    readOne: (args) => base.readOne(args),
    readAll: (args) => base.readAll(args),
    readByPerson: (args) => base.readByPerson(args),
    firstPositions: (persons) => base.firstPositions(persons),
    loadMany: (args) => base.loadMany(args),
    lastPosition: () => base.lastPosition(),
    types: async () => {
      const kinds = pendingEventTypes();
      kinds.add(await base.types());
      for (const staged of streams.values()) {
        kinds.add(kindsOfEvents(staged.events, await heldBefore(staged, staged.base + 1)));
      }
      for (const { position, schemaVersion } of resealed) {
        if (schemaVersion === undefined) continue;
        const [event] = await base.readAll({ afterPosition: position - 1, limit: 1 });
        if (event?.position === position) {
          kinds.add(
            kindsOfEvents(
              [{ ...event, metadata: { ...event.metadata, schemaVersion } }],
              await heldBefore(event, event.version),
            ),
          );
        }
      }
      return kinds.held();
    },
    recordMarks: async (args) => {
      marked.push(args);
    },
    marksOf: async (of) => {
      const recorded = await base.marksOf(of);
      const held = new Set(recorded.map(markSetKey));
      const begun = new Set(
        marked.flatMap(({ marks }) => marks.filter(({ begins }) => begins).map(markSetKey)),
      );
      const staged: StoredEventTypeMarks[] = [];
      for (const { marks, at } of marked) {
        for (const set of markSetsInOrder(marks)) {
          const key = markSetKey(set);
          const other =
            of !== undefined && (set.aggregateType !== of.aggregateType || set.type !== of.type);
          if (other || held.has(key)) continue;
          held.add(key);
          staged.push({ ...set, begins: begun.has(key), firstSeenAt: at, sealedThrough: null });
        }
      }
      const all = [
        ...recorded.map((set) => (begun.has(markSetKey(set)) ? { ...set, begins: true } : set)),
        ...staged,
      ];
      return sealed.reduce<readonly StoredEventTypeMarks[]>(withSealed, all);
    },
    markings: () => marked,
    recordSealed: async (args) => {
      sealed.push(args);
    },
    sealings: () => sealed,
    lineageNames: async () => {
      const names = new Map<string, LineageName>();
      for (const name of await base.lineageNames()) names.set(lineageKey(name), name);
      for (const { names: staged } of lineaged) {
        for (const { kind, scope, name, identity, role } of staged) {
          const kept = { kind, scope, name, identity, role };
          names.set(lineageKey(kept), kept);
        }
      }
      return [...names.values()];
    },
    recordLineage: async (args) => {
      lineaged.push(args);
    },
    lineages: () => lineaged,
    // An event given `from` is checked against the base store as it holds it now, and checked
    // again as it is written at commit.
    reseal: async (events) => {
      const left: number[] = [];
      for (const event of events) {
        if (event.from !== undefined) {
          const [held] = await base.readAll({ afterPosition: event.position - 1, limit: 1 });
          if (held?.position !== event.position || !holdsResealedFrom(held, event)) {
            left.push(event.position);
            continue;
          }
        }
        resealed.push(event);
      }
      return left;
    },
    reseals: () => resealed,
    batches: () =>
      [...streams.values()]
        .filter((staged) => staged.events.length > 0)
        .map(
          ({
            aggregateType,
            aggregateId,
            base: expectedVersion,
            events,
            persons,
            touches,
            seals,
            moved,
            basis,
          }) => ({
            aggregateType,
            aggregateId,
            expectedVersion,
            events: events.map(({ position: _position, ...event }) => event),
            persons: [...persons.values()],
            touches: [...touches],
            seals: [...seals.values()],
            ...(moved.length === 0 ? {} : { moved }),
            ...(basis === null || basis === undefined ? {} : { basis }),
            positions: events.map((event) => event.position),
          }),
        ),
  };
};
