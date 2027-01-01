import type { StoredEvent } from "../../contracts/event.ts";
import type { RestrictionBasis } from "../../modules/personal-data.ts";
import type { KeyedPerson } from "./personal-key-store.ts";

/**
 * An event the kernel hands to the store: everything except the global position, which the store
 * assigns when it commits.
 */
export type PendingEvent = Omit<StoredEvent, "position">;

export interface AppendArgs {
  readonly aggregateType: string;
  readonly aggregateId: string;
  /**
   * The version the stream must still be at; otherwise the append throws `ConcurrencyError`.
   */
  readonly expectedVersion: number;
  readonly events: readonly PendingEvent[];
  /**
   * The people whose personal data the events depend on, each with the key it was read or is
   * sealed under: those the state the events were decided on held, and those whose fields the
   * events seal. The store appends only while each one named with a fingerprint still holds that
   * key, in force unless it was read `retained`, and otherwise throws `ForgottenSinceLoadError`, a
   * `ConcurrencyError`; one named with `null` needs nothing. Checked with `checkAppend`, in the
   * transaction that writes the events.
   */
  readonly persons?: readonly KeyedPerson[];
  /**
   * The people the events touch: the store refuses the append with `ProcessingRestrictedError`
   * while one of them is restricted as a whole, checked the same way.
   */
  readonly touches?: readonly string[];
  /**
   * The keys the events seal new data under: the store refuses the append with
   * `ProcessingRestrictedError` while the key's category, or its person as a whole, is
   * restricted, checked the same way. Each is also checked as `persons` is.
   */
  readonly seals?: readonly KeyedPerson[];
  /**
   * The basis the command processes restricted data on, for the runtime's own event store, which
   * checks no restriction it opens; a store ignores it.
   */
  readonly basis?: RestrictionBasis;
  /**
   * What the command read of fields that moved to another category, each with those it was sealed
   * in, for the runtime's own event store, which seals the events; a store ignores it.
   */
  readonly moved?: readonly { readonly value: unknown; readonly sealedIn: readonly string[] }[];
}

export interface AppendResult {
  readonly version: number;
  readonly events: readonly StoredEvent[];
}

export interface LoadArgs {
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly fromVersion?: number;
  /**
   * The last version read, for a window of the stream; `version` is still the stream's head.
   */
  readonly toVersion?: number;
}

export interface LoadResult {
  readonly events: readonly StoredEvent[];
  readonly version: number;
  /**
   * Each person whose sealed fields opened, once per key that opened them, set by the kernel,
   * which opens them; a store leaves it out.
   */
  readonly opened?: readonly KeyedPerson[];
}

/**
 * Events the reader of `readAll` passes by: those of `kinds`, by the names they are stored under.
 */
export interface SkippedEvents {
  readonly kinds: readonly Pick<StoredEventType, "aggregateType" | "type">[];
  /**
   * How far to look for events of other kinds: the read returns none past this position, so it
   * never goes through more of the stream than that however few there are.
   */
  readonly through: number;
}

export interface ReadAllArgs {
  readonly afterPosition: number;
  readonly limit: number;
  /**
   * Given, the store may leave those events out and stop at `through`, which spares it reading
   * them. A hint: a store that reads as if it were not there is right too, only slower.
   */
  readonly skip?: SkippedEvents;
}

/**
 * What `readByPerson` reads: the events of `person` past `afterPosition`, at most `limit`, in
 * position order.
 */
export interface ReadByPersonArgs extends Omit<ReadAllArgs, "skip"> {
  readonly person: string;
}

/**
 * An event `reseal` writes again where it is: the payload and `person` it gets, everything else
 * as stored.
 */
export interface ResealedEvent {
  readonly position: number;
  readonly payload: unknown;
  readonly person: string | null;
  /**
   * The schema version the payload is written in, for one rewritten in its current shape; the
   * event keeps the one it has when left out.
   */
  readonly schemaVersion?: number;
  /**
   * The event as the caller read it, which it was rewritten from: given, the store leaves the
   * event if it holds anything else by the time it writes.
   */
  readonly from?: ResealedFrom;
}

/**
 * What an event held when it was read: its payload and the schema version it was written in.
 */
export interface ResealedFrom {
  readonly payload: unknown;
  readonly schemaVersion: number;
}

/**
 * One kind of event a store holds: its aggregate type, its type and the schema version it was
 * written in.
 */
export interface StoredEventType {
  readonly aggregateType: string;
  readonly type: string;
  readonly schemaVersion: number;
  /**
   * Whether an event of this kind opened a stream: an event at version 1 of its stream, or the
   * first one the runtime did not write, after only its own such as a `ScheduledCommandFailed`,
   * was appended in it, or a `reseal` wrote one in it. Once true, never false again.
   */
  readonly opened: boolean;
}

/**
 * What an event type's payload schema marked as personal data: the fields it seals, the category
 * each is sealed under, and the field that names the person, `null` when the stream's id names
 * them.
 */
export interface RecordedPersonalMarks {
  readonly person: string | null;
  readonly fields: readonly string[];
  readonly categories: Readonly<Record<string, string>>;
  /**
   * The top-level fields of every payload schema the set was recorded with, in code-point order:
   * those its events can hold. Not part of the fingerprint, so `recordMarks` widens it. Left out
   * of a set recorded before Bounda kept it, which says nothing of the fields its events hold.
   */
  readonly holds?: readonly string[];
}

/**
 * What names one set of marks an event type had, as `recordSealed` takes it.
 */
export interface EventTypeMarksKey {
  readonly aggregateType: string;
  readonly type: string;
  /**
   * What tells the set from the type's other sets: the runtime derives it from the marks, so
   * equal marks give equal fingerprints.
   */
  readonly fingerprint: string;
}

/**
 * One set of marks an event type had, as `recordMarks` takes it.
 */
export interface EventTypeMarks extends EventTypeMarksKey {
  /**
   * `null` for a type whose payload marks nothing.
   */
  readonly marks: RecordedPersonalMarks | null;
  /**
   * Whether the type's module exports `begin` in the code that records the set, so an event of it
   * that opened a stream set its state up. Left out, it does not.
   */
  readonly begins?: boolean;
}

/**
 * A set of marks as the store keeps it, with when it was first recorded.
 */
export interface StoredEventTypeMarks extends EventTypeMarks {
  /**
   * Whether any call recorded the set with `begins`: once true, never false again.
   */
  readonly begins: boolean;
  readonly firstSeenAt: string;
  /**
   * The global position through which a walk of the store under this set last sealed every
   * value, as `recordSealed` raised it; `null` while none did, or once another set of the type
   * sealed as far since.
   */
  readonly sealedThrough: number | null;
}

export interface RecordSealedArgs {
  readonly sets: readonly EventTypeMarksKey[];
  /**
   * The global position the walk sealed every value through.
   */
  readonly through: number;
}

export interface RecordMarksArgs {
  readonly marks: readonly EventTypeMarks[];
  /**
   * When the sets were seen: what each one recorded for the first time keeps as `firstSeenAt`.
   */
  readonly at: string;
}

export interface MarksOfArgs {
  readonly aggregateType: string;
  readonly type: string;
}

/**
 * What a name is to its lineage: the name the lineage is written under now (`current`), one it was
 * written under before (`former`), one of another lineage it took in (`merged`), or the name of a
 * lineage nothing writes any more (`retired`).
 */
export type LineageRole = "current" | "former" | "merged" | "retired";

/**
 * One name of a lineage, as `recordLineage` takes it and `lineageNames` reads it: told apart by its
 * kind, scope and name together, none of which means anything to the store.
 */
export interface LineageName {
  /**
   * What the lineage is of, such as `"event"` for an event type's.
   */
  readonly kind: string;
  /**
   * What the name is unique within for its kind, such as an event type's aggregate.
   */
  readonly scope: string;
  readonly name: string;
  /**
   * The name that identifies the lineage the name belongs to.
   */
  readonly identity: string;
  readonly role: LineageRole;
}

export interface RecordLineageArgs {
  readonly names: readonly LineageName[];
}

export interface LoadManyArgs {
  readonly aggregateType: string;
  readonly aggregateIds: readonly string[];
}

export interface ReadOneArgs {
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly eventId: string;
}

/**
 * Streams are keyed by aggregate type and id; every event also gets a position in one global
 * sequence. `readAll` must return only committed events, in position order, and never an event
 * while one with a lower position is still uncommitted. `readByPerson` reads the events whose
 * `person` is the one given, under the same guarantees.
 */
export interface EventStore {
  append(args: AppendArgs): Promise<AppendResult>;
  load(args: LoadArgs): Promise<LoadResult>;
  /**
   * The event with id `eventId` in the stream, or `null` when the stream holds none. Reads that
   * one event, never the rest of its stream.
   */
  readOne(args: ReadOneArgs): Promise<StoredEvent | null>;
  readAll(args: ReadAllArgs): Promise<readonly StoredEvent[]>;
  readByPerson(args: ReadByPersonArgs): Promise<readonly StoredEvent[]>;
  /**
   * The position of the first event of each of `persons` that has one, as `readByPerson` would
   * read it, in one read however many they are: a person with none is left out.
   */
  firstPositions(persons: readonly string[]): Promise<ReadonlyMap<string, number>>;
  /**
   * The whole stream of each of `aggregateIds`, every one of `aggregateType`, its events in version
   * order as `load` reads them, in one read however many they are: a stream with no event is left
   * out.
   */
  loadMany(args: LoadManyArgs): Promise<ReadonlyMap<string, readonly StoredEvent[]>>;
  lastPosition(): Promise<number>;
  /**
   * The store's catalogue of event types: every kind of event it holds, each once, in no order,
   * and a kind no event has any more after a `reseal` took its events to another schema version.
   * `append` records the kinds of its events in its own transaction, so a kind is there once an
   * event of it commits and never before, and `reseal` records the kind it gives an event; each
   * sets `opened` the same way. Read from the store every time, never from a copy in memory.
   */
  types(): Promise<readonly StoredEventType[]>;
  /**
   * Records, in one transaction, each set of marks its aggregate type, type and fingerprint have
   * no set for yet, and leaves a set already recorded as it is, whatever the new one holds but for
   * `begins`, which a set given with it raises, and `marks.holds`, which takes the fields of the
   * one given it lacks, in code-point order, unless the set recorded has none: a set is written
   * once and never removed, and only `recordSealed`, `begins` and `holds` change it. Each set recorded takes the next place in the order
   * `marksOf` reads, never by a clock; those of one call in the code-point order of their
   * aggregate type, type and fingerprint, so two callers recording the same sets at once never
   * wait on each other in a loop. A write, refused behind the tenant's fence as `append` is.
   */
  recordMarks(args: RecordMarksArgs): Promise<void>;
  /**
   * Every set of marks recorded for the type given, or for every type when none is given, in the
   * order they were first recorded; none for a type never recorded. Read from the store every
   * time.
   */
  marksOf(args?: MarksOfArgs): Promise<readonly StoredEventTypeMarks[]>;
  /**
   * Records, in one transaction, that every value of each set given is sealed through
   * `through`: raises the set's `sealedThrough` to it, never lowers it, and clears it on the
   * type's other sets whose `sealedThrough` is no further, so the set sealed last holds the
   * highest. A set not recorded is left as it is. A write, refused behind the tenant's fence as
   * `append` is.
   */
  recordSealed(args: RecordSealedArgs): Promise<void>;
  /**
   * Every name of every lineage recorded, each once, in no order. Read from the store every time,
   * never from a copy in memory.
   */
  lineageNames(): Promise<readonly LineageName[]>;
  /**
   * Records, in one transaction, each name given by its kind, scope and name: one not recorded yet
   * is added, and one recorded takes the identity and role given; of a name given twice, the last
   * counts. A name is never removed. The names of one call are written in the code-point order of
   * their kind, scope and name, so two callers recording the same names at once never wait on each
   * other in a loop. A write, refused behind the tenant's fence as `append` is.
   */
  recordLineage(args: RecordLineageArgs): Promise<void>;
  /**
   * Replaces the payload and `person` of the event at each position given, and its
   * `metadata.schemaVersion` when given, and nothing else of it. An event given `from` is written
   * only while it still holds that payload, keys in any order alike, in that schema version,
   * checked and written with no other write between. Resolves to the positions it left: those the
   * store does not hold, and those no longer as their `from` says. Every read after it,
   * `readByPerson` included, sees the event as written again. Only the runtime calls it, to seal in
   * place the personal fields of events written before their schema marked them, or in an older
   * shape.
   */
  reseal(events: readonly ResealedEvent[]): Promise<readonly number[]>;
}
