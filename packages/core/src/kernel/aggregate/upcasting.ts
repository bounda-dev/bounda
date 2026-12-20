import type {
  EventStore,
  LoadArgs,
  ReadAllArgs,
  ReadByPersonArgs,
  ReadOneArgs,
} from "../../adapter/storage/event-store.ts";
import { ConfigurationError, SchemaAheadError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import {
  carryOpening,
  envelopesIn,
  type FedEnvelopes,
  redactedIn,
  retainedHidden,
} from "../personal-data/event-store.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { fedEnvelopes, redactedFeeds, undeclaredIn } from "../personal-data/older-shapes.ts";
import { handedOutPayload } from "../personal-data/redaction-targets.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { metNewerCode } from "../shared/newer-code.ts";
import { contextOf, readAs } from "./as-stored.ts";
import type { AggregatesRuntime, ShapeRuntime } from "./runtime.ts";
import {
  holderOf,
  knownVersionOf,
  type StoredTypes,
  stateHistoryOf,
  withHolder,
} from "./stored-types.ts";

export interface UpcastPayloadFunction {
  <Context = UpcastContext>(
    upcasts: readonly ((payload: never, context: Context) => unknown)[],
    from: number,
    payload: unknown,
    context: Context,
  ): unknown;
}

/**
 * A payload stored with schema version `from`, passed through the upcasts from that version on: an
 * event's, or a scheduled command's with its own context.
 */
export const upcastPayload: UpcastPayloadFunction = <Context>(
  upcasts: readonly ((payload: never, context: Context) => unknown)[],
  from: number,
  payload: unknown,
  context: Context,
) => {
  let upcast = payload;
  for (const step of upcasts.slice(from - 1))
    upcast = (step as (payload: unknown, context: Context) => unknown)(upcast, context);
  return upcast;
};

/**
 * Why an event could not be read: `SchemaAheadError` when the store's catalogue holds its kind, so
 * a Bounda writer wrote it, `ConfigurationError` when nothing that records the kinds it writes did.
 */
export type UnreadableError = SchemaAheadError | ConfigurationError;

/**
 * The first event a read met that newer code wrote, and why it cannot be read: an
 * `UnreadableError`, or what an upcast threw that met newer code.
 */
export interface UnreadableEvent {
  readonly event: StoredEvent;
  readonly error: unknown;
}

/**
 * What `readReadable` read: every event before the first one newer code wrote, and that one when
 * the read met it. An event an upcast threw on is among the events, as `unreadOf` tells.
 */
export interface ReadableEvents {
  readonly events: readonly StoredEvent[];
  readonly unreadable?: UnreadableEvent;
}

export interface Unread {
  readonly error: unknown;
}

export interface UnreadOfFunction {
  (event: StoredEvent): Unread | undefined;
}

// The events handed out as stored because an upcast threw on them, each a copy of its own, so a
// mark never outlives the read that made it.
const unreadEvents = new WeakMap<StoredEvent, Unread>();

// An event `readReadable`, or a read `keepingUnread`, hands out as stored rather than rejecting:
// whoever takes it fails on it the way it fails on anything else; anyone else passes by.
export const unreadOf: UnreadOfFunction = (event) => unreadEvents.get(event);

// Enumerable, so a store that spreads the arguments it passes down keeps it.
const KEEP_UNREAD: unique symbol = Symbol("bounda.keepUnread");

export interface KeepingUnreadFunction {
  <Args extends LoadArgs | ReadOneArgs | ReadByPersonArgs>(args: Args): Args;
}

// A load or a `readOne` whose reader fails on its own what an upcast threw on, as `unreadOf` tells,
// rather than taking the read as refused: only the loader of process instances, whose state fails
// the instance alone, and the backfill naming a letter's instance. Every other read rejects, so
// nothing else reads a payload in a shape not its own. Of a person's events, those newer code wrote
// come out so too, for what moves their values and leaves such an event to that code.
export const keepingUnread: KeepingUnreadFunction = (args) => ({ ...args, [KEEP_UNREAD]: true });

export interface ReadOrThrowFunction {
  (event: StoredEvent): void;
}

export const readOrThrow: ReadOrThrowFunction = (event) => {
  const unread = unreadOf(event);
  if (unread !== undefined) throw unread.error;
};

/**
 * An event store that refuses every event newer code wrote, as `withUpcasting` and
 * `withReadGuard` describe, and can read the global stream up to the first of them.
 */
export interface GuardedEventStore extends EventStore {
  /**
   * `readAll`, but an event newer code wrote ends the read instead of rejecting it, so a
   * subscriber behind it still reaches it, and one an upcast throws on comes out as `unreadOf`
   * tells: for the dispatcher and the readers that page as it does, since any other reader would
   * take the short read for the end of the stream.
   */
  readReadable(args: ReadAllArgs): Promise<ReadableEvents>;
}

export interface WithUpcastingArgs {
  readonly eventStore: EventStore;
  readonly aggregates: AggregatesRuntime;
  /**
   * The kinds of event the catalogue held when the app started.
   */
  readonly stored: StoredTypes;
  // Whose sources tell the aggregate of the event a `ProcessHandled` names, for its current name.
  readonly processes?: Pick<ProcessesRuntime, "byName">;
}

export interface WithUpcastingFunction {
  (args: WithUpcastingArgs): GuardedEventStore;
}

type Reading =
  | { readonly event: StoredEvent }
  | { readonly unreadable: StoredEvent; readonly known: number | null }
  | { readonly unread: StoredEvent; readonly error: unknown };

interface GuardArgs extends WithUpcastingArgs {
  // Whether an event this code reads comes out in its current shape, or as stored.
  readonly current: boolean;
}

// What the fields of an event stored in an older shape, in its payload or its process's state, give
// in `changed`, its copy in the current shape.
interface Feeds {
  // The fields of `changed` that `redacted`, sealed for good, give.
  readonly redacted: (
    event: StoredEvent,
    changed: StoredEvent,
    redacted: readonly string[],
  ) => readonly string[];
  // The envelopes of `event`, by the fields of `changed` their values give.
  readonly envelopes: (event: StoredEvent, changed: StoredEvent) => FedEnvelopes;
}

// The event with each of `fields` its holder holds `null`, as a redaction that sealed it for good
// leaves it.
const redactedAway = (event: StoredEvent, fields: readonly string[]): StoredEvent => {
  const holder = holderOf(event);
  return fields.length === 0 || holder === null
    ? event
    : {
        ...event,
        payload: withHolder(event, {
          ...holder,
          ...Object.fromEntries(fields.map((f) => [f, null])),
        }),
      };
};

// The feeds of an event stored at version `from` of `shape`, through the upcasts after it. What a
// redaction sealed for good, or an envelope, names is held in a record.
const feedsOf = (shape: ShapeRuntime, from: number): Feeds => {
  const fedFrom = (read: StoredEvent, changed: StoredEvent) => ({
    upcast: (holder: Readonly<Record<string, unknown>>) =>
      upcastPayload(shape.upcasts, from, holder, contextOf(read)),
    payload: holderOf(read) as Readonly<Record<string, unknown>>,
    current: holderOf(changed),
    marked: shape.personal?.fields ?? [],
  });
  return {
    redacted: (read, changed, redacted) =>
      redactedFeeds({ ...fedFrom(read, changed), redacted }).fields,
    envelopes: (read, changed) => {
      const { marked, ...args } = fedFrom(read, changed);
      const undeclared = args.current === null ? [] : undeclaredIn(shape.schema, args.current);
      const personal = [...marked, ...undeclared];
      return fedEnvelopes({ ...args, envelopes: envelopesIn(read), personal });
    },
  };
};

interface RewrittenAs {
  readonly feeds?: Feeds;
  // What the code marks of the type the event is read as.
  readonly marks?: PersonalMarks | null;
}

// What `change` makes of an event read, and of its variant that reads what a forgetting kept as
// `null`, each carrying what the personal-data store knew of the event, by the fields `feeds` tells
// in its new shape, and what it was read from. Each field a redaction sealed for good gives reads
// `null`, as once the event is written in that shape it is sealed for good.
const rewritten = (
  event: StoredEvent,
  change: (held: StoredEvent) => StoredEvent,
  { feeds, marks }: RewrittenAs = {},
): StoredEvent => {
  const changed = change(event);
  if (changed === event) return event;
  const held = retainedHidden(event);
  const hidden = held === null ? undefined : change(held);
  const redacted = redactedIn(event);
  const holder = holderOf(changed);
  const named =
    feeds === undefined || redacted.length === 0
      ? undefined
      : feeds.redacted(event, changed, redacted).filter((field) => holder?.[field] !== undefined);
  const read = redactedAway(changed, named ?? []);
  const readHidden = hidden === undefined ? undefined : redactedAway(hidden, named ?? []);
  for (const each of [read, readHidden]) if (each !== undefined) readAs(each, event);
  // Told only when asked, as an export asks: most reads never do.
  const envelopes = feeds === undefined ? undefined : () => feeds.envelopes(event, changed);
  return carryOpening({
    from: event,
    to: read,
    hidden: readHidden,
    redacted: named,
    envelopes,
    marks,
  });
};

const guarded = ({
  eventStore,
  aggregates,
  stored,
  current,
  processes,
}: GuardArgs): GuardedEventStore => {
  const reading = (event: StoredEvent): Reading => {
    const { aggregateType, type: storedType, metadata } = event;
    const lineage = aggregates.byName[aggregateType]?.lineage.get(storedType);
    const type = lineage?.type ?? storedType;
    const named = (held: StoredEvent): StoredEvent =>
      held.type === type ? held : { ...held, type };
    // No module reads a retired type, so it is read as stored, whatever version wrote it, under
    // its current name.
    if (lineage?.retired === true) return { event: rewritten(event, named) };
    const known = knownVersionOf({ aggregates, aggregateType, type });
    const from = metadata.schemaVersion;
    // A kind the catalogue held at the start that no module reads any more is read as stored.
    if (known === null && stored.has({ aggregateType, type: storedType, schemaVersion: from })) {
      return { event };
    }
    if (known === null || from > known) return { unreadable: event, known };
    if (!current) return { event: rewritten(event, named) };
    const upcast = (): StoredEvent => {
      // The runtime's own events have no module, and only ever one version but for the process
      // state some carry, which has a history of its own; what they copied of the app's types
      // reads as those read.
      const runtime = aggregates.byName[aggregateType]?.eventsByType[type];
      if (runtime === undefined) {
        const state = stateHistoryOf({ aggregates, aggregateType, type });
        const handedOut = (held: StoredEvent): StoredEvent => {
          const payload = handedOutPayload(held, { aggregates, processes });
          return payload === held.payload ? held : { ...held, payload };
        };
        if (state === null || from === state.schemaVersion) {
          return rewritten(event, handedOut);
        }
        return rewritten(
          event,
          (held) => {
            const out = handedOut(held);
            if (!isRecord(out.payload)) return out;
            return {
              ...out,
              payload: {
                ...out.payload,
                state: upcastPayload(state.upcasts, from, out.payload.state, contextOf(held)),
              },
              metadata: { ...held.metadata, schemaVersion: state.schemaVersion },
            };
          },
          { feeds: feedsOf(state, from) },
        );
      }
      if (from === known) return rewritten(event, named, { marks: runtime.personal });
      return rewritten(
        event,
        (held) => ({
          ...named(held),
          payload: upcastPayload(runtime.upcasts, from, held.payload, contextOf(held)),
          metadata: { ...held.metadata, schemaVersion: runtime.schemaVersion },
        }),
        { feeds: feedsOf(runtime, from), marks: runtime.personal },
      );
    };
    try {
      return { event: upcast() };
    } catch (error) {
      // A copy as stored, under its current name, marked with what the upcast threw, as is the
      // copy that hides what a forgetting kept.
      const unread = rewritten(event, (held) => ({ ...named(held) }));
      for (const each of [unread, retainedHidden(unread)]) {
        if (each !== null) unreadEvents.set(each, { error });
      }
      return { unread, error };
    }
  };
  // Asked of the catalogue only once an event cannot be read, through the store that read it, so a
  // transaction sees the kinds it recorded itself.
  const errorOf = async (event: StoredEvent, known: number | null): Promise<UnreadableError> => {
    const { id, aggregateType, aggregateId, type, position, metadata } = event;
    const recorded = (await eventStore.types()).some(
      (kind) =>
        kind.aggregateType === aggregateType &&
        kind.type === type &&
        kind.schemaVersion === metadata.schemaVersion,
    );
    if (recorded) {
      return new SchemaAheadError({
        eventId: id,
        aggregateType,
        aggregateId,
        type,
        position,
        schemaVersion: metadata.schemaVersion,
        known,
      });
    }
    return new ConfigurationError(
      `Event ${id} (${aggregateType}.${type} of ${aggregateType}:${aggregateId}, position ${position}) was written with schema version ${metadata.schemaVersion}, which this code does not read, and the store's catalogue of event types does not hold its kind: no Bounda writer wrote it. Find what wrote it outside Bounda`,
    );
  };
  // `keepUnread`: an event an upcast threw on comes out marked, unless the upcast met newer code.
  const readable = async (event: StoredEvent, keepUnread = false): Promise<StoredEvent> => {
    const read = reading(event);
    if ("event" in read) return read.event;
    if ("unread" in read) {
      if (keepUnread && !metNewerCode(read.error)) return read.unread;
      throw read.error;
    }
    throw await errorOf(read.unreadable, read.known);
  };
  const asReadOrStored = async (event: StoredEvent): Promise<StoredEvent> => {
    const read = reading(event);
    if ("event" in read) return read.event;
    if ("unread" in read) return read.unread;
    const stored = { ...event };
    unreadEvents.set(stored, { error: await errorOf(event, read.known) });
    return stored;
  };
  const everyReadable = async (
    events: readonly StoredEvent[],
    keepUnread = false,
  ): Promise<StoredEvent[]> => {
    const read: StoredEvent[] = [];
    for (const event of events) read.push(await readable(event, keepUnread));
    return read;
  };
  return {
    append: (args) => eventStore.append(args),
    load: async (args) => {
      const loaded = await eventStore.load(args);
      const keepUnread = Reflect.get(args, KEEP_UNREAD) === true;
      return { ...loaded, events: await everyReadable(loaded.events, keepUnread) };
    },
    readOne: async (args) => {
      const event = await eventStore.readOne(args);
      return event === null ? null : readable(event, Reflect.get(args, KEEP_UNREAD) === true);
    },
    readAll: async (args) => everyReadable(await eventStore.readAll(args)),
    readByPerson: async (args) => {
      const events = await eventStore.readByPerson(args);
      return Reflect.get(args, KEEP_UNREAD) === true
        ? Promise.all(events.map(asReadOrStored))
        : everyReadable(events);
    },
    firstPositions: (persons) => eventStore.firstPositions(persons),
    loadMany: async (args) => {
      const loaded = new Map<string, readonly StoredEvent[]>();
      for (const [id, events] of await eventStore.loadMany(args)) {
        loaded.set(id, await everyReadable(events));
      }
      return loaded;
    },
    lastPosition: () => eventStore.lastPosition(),
    types: () => eventStore.types(),
    recordMarks: (args) => eventStore.recordMarks(args),
    marksOf: (args) => eventStore.marksOf(args),
    recordSealed: (args) => eventStore.recordSealed(args),
    lineageNames: () => eventStore.lineageNames(),
    recordLineage: (args) => eventStore.recordLineage(args),
    reseal: (events) => eventStore.reseal(events),
    readReadable: async (args) => {
      const events: StoredEvent[] = [];
      for (const event of await eventStore.readAll(args)) {
        const read = reading(event);
        if ("event" in read) {
          events.push(read.event);
          continue;
        }
        if ("unread" in read && !metNewerCode(read.error)) {
          events.push(read.unread);
          continue;
        }
        const error = "unread" in read ? read.error : await errorOf(event, read.known);
        return { events, unreadable: { event, error } };
      }
      return { events };
    },
  };
};

/**
 * So `evolve`, policies, processes, projections and everything else that reads only ever see
 * current names and payloads. An event stored under a former name is read under its current one,
 * upcast from the version it was stored in, a process's lifecycle event carries its state upcast
 * so, and the types the runtime's own events copied read as theirs do. An event newer code wrote
 * after the app started, a schema version past the one this code reads or a kind it has no module
 * for, rejects every read that meets it with `SchemaAheadError`, or `ConfigurationError` when no
 * Bounda writer recorded its kind; a kind the catalogue held at the start, and a retired type in
 * any version, is read as stored, the latter under its current name. An upcast that throws
 * rejects the read with what it threw, but `readReadable`, and a read `keepingUnread`, hand the
 * event out as stored, as `unreadOf` tells, unless what it threw met newer code.
 * Writes pass through untouched, since the pipeline stamps them with the current version.
 */
export const withUpcasting: WithUpcastingFunction = (args) => guarded({ ...args, current: true });

/**
 * As `withUpcasting`, but every event comes out as stored, never upcast, only under its current
 * name: for what writes events again in place, which must never rewrite one newer code wrote, and
 * never writes the type.
 */
export const withReadGuard: WithUpcastingFunction = (args) => guarded({ ...args, current: false });
