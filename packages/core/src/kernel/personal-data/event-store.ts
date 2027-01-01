import { ForgottenSinceLoadError } from "../../adapter/storage/append-checks.ts";
import type { AppendArgs, EventStore, PendingEvent } from "../../adapter/storage/event-store.ts";
import { type KeyedPerson, keyedPersonId } from "../../adapter/storage/personal-key-store.ts";
import { SealedElsewhereError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { holderOf } from "../aggregate/stored-types.ts";
import { asksStored, keepsUnread, markUnread } from "../aggregate/unread.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { stateKeys } from "../process/state-keys.ts";
import type { HeldSource } from "../read-model/copied-from.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { sameValueText } from "../shared/value-search.ts";
import {
  categoryOf,
  heldFingerprint,
  holdsSealed,
  isSealed,
  type PersonalKey,
  refuseSealed,
  type SealedValue,
  seal,
} from "./crypto.ts";
import { stampFence } from "./fences.ts";
import { eventOwner } from "./field-categories.ts";
import type { FieldMovesTold } from "./field-moves-told.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "./marks.ts";
import { type MovedValue, movedAmong, sealedInOf } from "./moved-values.ts";
import { eventPlaces } from "./places.ts";
import { lifecycleStateOf, sealLifecycleEvent } from "./process-state.ts";
import { opensRequested } from "./refusal.ts";
import { type CopySource, openCopy } from "./sealed-copy.ts";
import type { FieldPlaces } from "./sealed-place.ts";
import type { PersonalKeys } from "./wrapped-keys.ts";

export interface WithPersonalDataArgs {
  readonly eventStore: EventStore;
  readonly aggregates: AggregatesRuntime;
  /**
   * Whose state schemas mark the fields their lifecycle events seal.
   */
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly keys: PersonalKeys;
  /**
   * For the states that copy a field on its way to another category: left out by a store that only
   * reads, or that no process writes to.
   */
  readonly moves?: FieldMovesTold;
  /**
   * For an app whose ports tell recipients: each read takes the head of the stream first, and
   * what it opens carries it, so a disclosure of it can tell whether the person's stream moved
   * since.
   */
  readonly fenced?: boolean;
}

export interface WithPersonalDataFunction {
  (args: WithPersonalDataArgs): EventStore;
}

const personOf = (event: PendingEvent, payload: Record<string, unknown>, field: string): string => {
  const value = payload[field];
  if ((typeof value !== "string" && typeof value !== "number") || value === "") {
    throw new ValidationError(
      `Event ${event.type} of ${event.aggregateType}:${event.aggregateId} names no person in "${field}"`,
      [{ path: [field], message: "Expected a non-empty string" }],
    );
  }
  return String(value);
};

// The keys each event handed out was opened under, by the event: a failure of the work that read
// it is sealed under none other.
const openings = new WeakMap<StoredEvent, readonly KeyedPerson[]>();

export interface OpenedUnderFunction {
  (event: StoredEvent): readonly KeyedPerson[];
}

/**
 * The persons whose sealed fields `event` was handed out with opened, each with the key that
 * opened them; none for an event this store did not hand out, or opened nothing of.
 */
export const openedUnder: OpenedUnderFunction = (event) => openings.get(event) ?? [];

// The fields of each event handed out that a redaction sealed for good, by the event.
const sealedForGood = new WeakMap<StoredEvent, readonly string[]>();

export interface RedactedInFunction {
  (event: StoredEvent): readonly string[];
}

/**
 * The fields of `event` a redaction sealed for good, as their envelopes say: they read `null`.
 * None for an event this store did not hand out.
 */
export const redactedIn: RedactedInFunction = (event) => sealedForGood.get(event) ?? [];

// The same of the event as it was stored, by the names it had there, which no upcast changes.
const sealedAsStored = new WeakMap<StoredEvent, readonly string[]>();

export interface RedactedSinceFunction {
  (read: StoredEvent, stored: StoredEvent): boolean;
}

/**
 * Whether `stored`, the event as the store holds it now, has a field a redaction sealed for good
 * that it did not when `read` was read.
 */
export const redactedSince: RedactedSinceFunction = (read, { aggregateType, payload }) => {
  const holder = processOfStream(aggregateType) === null ? payload : lifecycleStateOf(payload);
  if (!isRecord(holder)) return false;
  const known = sealedAsStored.get(read) ?? [];
  return Object.entries(holder).some(
    ([field, value]) =>
      isSealed(value) && value.$personal.redacted === true && !known.includes(field),
  );
};

/**
 * A field an event held sealed, as its envelope names it: whose key opens it, and the category of
 * that key.
 */
export interface EnvelopedField {
  readonly person: string;
  readonly category: string;
  /**
   * The other categories it was sealed in before, where there is any.
   */
  readonly before?: readonly string[];
  /**
   * In an event handed out, the fingerprint of the key that opened it, as `openedUnder` tells it;
   * left out when none did.
   */
  readonly key?: string;
  // The other categories a copy opened comes from, where a process's state holds one.
  readonly sources?: readonly CopySource[];
}

export interface EverSealedInFunction {
  (enveloped: EnvelopedField): readonly string[];
}

export const everSealedIn: EverSealedInFunction = ({ category, before = [] }) => [
  category,
  ...before,
];

export type Envelopes = Readonly<Record<string, EnvelopedField>>;

// What a copy an upcast made holds sealed, by the fields of its shape: one envelope each, the
// envelopes of the values each is made of, as `copiedFrom` tells them, and every envelope that gives
// each field the values of several persons give.
export interface FedEnvelopes {
  readonly envelopes: Envelopes;
  readonly givers: Readonly<Record<string, readonly EnvelopedField[]>>;
  readonly shared: Readonly<Record<string, readonly EnvelopedField[]>>;
  // The envelopes of the values the upcasts do not tell the fields of: any may hold one.
  readonly untold: readonly EnvelopedField[];
}

// The fields each event handed out held sealed, by the event, or what tells them.
const envelopes = new WeakMap<StoredEvent, Envelopes | (() => FedEnvelopes)>();

// What the code marks today of the type of each event handed out that held fields sealed, by the
// event.
const marked = new WeakMap<StoredEvent, PersonalMarks>();

const fedIn = (event: StoredEvent): FedEnvelopes => {
  const held = envelopes.get(event);
  return typeof held === "function"
    ? held()
    : { envelopes: held ?? {}, givers: {}, shared: {}, untold: [] };
};

export interface EnvelopesInFunction {
  (event: StoredEvent): Envelopes;
}

/**
 * The fields `event` held sealed in the store, by name, as their envelopes say: what a type no
 * schema marks any more, as a retired one, holds personal. In a copy an upcast made, by the fields
 * of its shape each value gives. None for an event this store did not hand out.
 */
export const envelopesIn: EnvelopesInFunction = (event) => fedIn(event).envelopes;

export interface SealedCategoriesInFunction {
  (event: StoredEvent): (field: string) => readonly string[];
}

/**
 * The categories what a field of `event` reads as was sealed in: that of every value an upcast made
 * it of, and of every one the upcasts do not tell the field of. None for a value held in the clear,
 * nor of one no key opened, which gives nothing.
 */
export const sealedCategoriesIn: SealedCategoriesInFunction = (event) => {
  const { envelopes: fed, givers, shared, untold } = fedIn(event);
  return (field) => {
    const own = fed[field];
    const sealed = [
      ...(own === undefined ? [] : [own]),
      ...(givers[field] ?? []),
      ...(shared[field] ?? []),
      ...untold,
    ];
    return [
      ...new Set(
        sealed.flatMap((enveloped) => (enveloped.key === undefined ? [] : everSealedIn(enveloped))),
      ),
    ];
  };
};

export interface MovedInFunction {
  (event: StoredEvent, state?: PersonalMarks): readonly MovedValue[];
}

/**
 * What `event`, as handed out, reads of fields that moved: a process's lifecycle event, by what
 * its `state` marks.
 */
export const movedIn: MovedInFunction = (event, state) => {
  const sealedIn = sealedCategoriesIn(event);
  const marks = state ?? marked.get(event);
  return movedAmong(holderOf(event), (field) => [
    ...sealedIn(field),
    ...(marks?.fields.includes(field) ? [fieldCategory(marks, field)] : []),
  ]);
};

export interface KeysHoldingArgs {
  readonly event: StoredEvent;
  readonly person: string;
  readonly value: unknown;
}

export interface KeysHoldingFunction {
  (args: KeysHoldingArgs): ReadonlySet<string>;
}

// The fingerprints of the person's keys that opened the fields of `event` that read as `value`:
// those of every field that does, and of every value an upcast made one of. None for a value no
// field of the event holds as it is, as one a projection made.
export const keysHolding: KeysHoldingFunction = ({ event, person, value }) => {
  const { envelopes: fed, givers } = fedIn(event);
  const holder = holderOf(event) ?? {};
  if (value === undefined) return new Set();
  const written = sameValueText(value);
  return new Set(
    Object.entries(fed)
      .filter(([field]) => sameValueText(holder[field]) === written)
      .flatMap(([field, own]) => givers[field] ?? [own])
      .flatMap(({ person: of, key }) => (of === person && key !== undefined ? [key] : [])),
  );
};

/**
 * A value of an event handed out, with a key that opened it.
 */
export interface OpenedField {
  readonly field: string;
  readonly person: string;
  readonly category: string;
  /**
   * The category its field is in today, another one until what it holds has moved; `null` for a
   * field no longer marked.
   */
  readonly declared: string | null;
  readonly value: unknown;
  readonly key: { readonly fingerprint: string; readonly retained: boolean };
  // Where it was copied from, as `EnvelopedField` tells, for a copy.
  readonly from?: readonly HeldSource[];
}

export interface OpenedFieldsOfFunction {
  (event: StoredEvent): readonly OpenedField[];
}

/**
 * The fields `event` was handed out with opened, once for each key that opened what an upcast made
 * one of.
 */
export const openedFieldsOf: OpenedFieldsOfFunction = (event) => {
  const { envelopes: fed, givers } = fedIn(event);
  const holder = holderOf(event) ?? {};
  const marks = marked.get(event);
  const kept = openedUnder(event).filter(({ retained }) => retained === true);
  return Object.entries(fed).flatMap(([field, own]) => {
    const value = holder[field];
    if (value === undefined || value === null) return [];
    const declared = marks?.fields.includes(field) ? fieldCategory(marks, field) : null;
    return (givers[field] ?? [own]).flatMap(
      ({ person, category, key: fingerprint, sources = [] }) => {
        if (fingerprint === undefined) return [];
        const retained = kept.some(
          (one) => one.person === person && one.fingerprint === fingerprint,
        );
        const from = sources.map((source) => ({
          ...source,
          person,
          fingerprint: heldFingerprint(source.key),
        }));
        const key = { fingerprint, retained };
        return [
          { field, person, category, declared, value, key, ...(from.length === 0 ? {} : { from }) },
        ];
      },
    );
  });
};

export interface HoldsUnsealedFunction {
  (aggregates: Pick<AggregatesRuntime, "byName">, event: StoredEvent): boolean;
}

/**
 * Whether `event`, as handed out, holds a value the code marks that the store held in the clear,
 * though it names whom it is of: one written before the mark, which `openedFieldsOf` does not tell.
 */
export const holdsUnsealed: HoldsUnsealedFunction = (aggregates, event) => {
  const marks = aggregates.byName[event.aggregateType]?.eventsByType[event.type]?.personal ?? null;
  const { payload } = event;
  if (marks === null || !isRecord(payload)) return false;
  const holding = marks.fields.filter(
    (field) => payload[field] !== undefined && payload[field] !== null,
  );
  if (holding.length === 0) return false;
  if (marks.person !== null && personNamedBy(payload[marks.person]) === null) return false;
  const { envelopes: fed, givers } = fedIn(event);
  return holding.some((field) => fed[field] === undefined && givers[field] === undefined);
};

export interface CopiesOfKeptFunction {
  (event: StoredEvent): readonly string[];
}

// The fields of `event` that hold a copy of what a forgetting kept in another category.
export const copiesOfKept: CopiesOfKeptFunction = (event) => [
  ...new Set(
    openedFieldsOf(event)
      .filter(({ from = [] }) => from.some(({ key }) => key?.retained === true))
      .map(({ field }) => field),
  ),
];

// Each event handed out with a field opened under a key a forgetting kept, by the event: the same
// event with those fields `null`, as work that names no basis for them reads it.
const hiddenRetained = new WeakMap<StoredEvent, StoredEvent>();

export interface RetainedHiddenFunction {
  (event: StoredEvent): StoredEvent | null;
}

/**
 * The event with every field opened under a key a forgetting kept read as `null`; `null` for one
 * that opened none.
 */
export const retainedHidden: RetainedHiddenFunction = (event) => hiddenRetained.get(event) ?? null;

export interface WithoutRetainedFunction {
  (event: StoredEvent): StoredEvent;
}

/**
 * The event as work that names no basis for what a forgetting kept reads it: those fields `null`,
 * as if forgotten, the rest as opened.
 */
export const withoutRetained: WithoutRetainedFunction = (event) => retainedHidden(event) ?? event;

export interface CarryOpeningArgs {
  readonly from: StoredEvent;
  // A copy of `from` made after it was handed out, as an upcast makes.
  readonly to: StoredEvent;
  // The same copy made of `from`'s fields kept under an erasure exemption read as `null`.
  readonly hidden?: StoredEvent | undefined;
  // The fields of the copy that what a redaction sealed for good in `from` gives; those same
  // fields when absent.
  readonly redacted?: readonly string[] | undefined;
  // What tells `from`'s envelopes by the fields of the copy; `from`'s as they are when absent.
  readonly envelopes?: (() => FedEnvelopes) | undefined;
  // What the code marks of the copy's fields; what it marks of `from`'s when absent.
  readonly marks?: PersonalMarks | null | undefined;
}

export interface CarryOpeningFunction {
  (args: CarryOpeningArgs): StoredEvent;
}

// Told at most once, however often an export asks, since the telling runs the upcasts again.
const toldOnce = (tell: () => FedEnvelopes): (() => FedEnvelopes) => {
  let told: FedEnvelopes | undefined;
  return () => {
    told ??= tell();
    return told;
  };
};

// `to`, opened as `from` was, and `hidden` with it.
export const carryOpening: CarryOpeningFunction = ({
  from,
  to,
  hidden,
  redacted = redactedIn(from),
  envelopes: tell,
  marks = marked.get(from),
}) => {
  const fed = tell === undefined ? (envelopes.get(from) ?? {}) : toldOnce(tell);
  openings.set(to, openedUnder(from));
  sealedForGood.set(to, redacted);
  const stored = sealedAsStored.get(from) ?? [];
  sealedAsStored.set(to, stored);
  envelopes.set(to, fed);
  if (marks) marked.set(to, marks);
  if (hidden !== undefined) {
    if (marks) marked.set(hidden, marks);
    sealedForGood.set(hidden, redacted);
    sealedAsStored.set(hidden, stored);
    envelopes.set(hidden, fed);
    openings.set(
      hidden,
      openedUnder(from).filter(({ retained }) => retained !== true),
    );
    hiddenRetained.set(to, hidden);
  }
  return to;
};

/**
 * The keys one call needs, each fetched once: a load reads many events of one person, and an
 * append may write several. Never kept past the call, so a key removed meanwhile is never added
 * back from here.
 */
const keyCache = <Key>() => {
  const keys = new Map<string, Promise<Key>>();
  return (person: string, under: string, open: () => Promise<Key>): Promise<Key> => {
    const id = JSON.stringify([person, under]);
    const cached = keys.get(id);
    if (cached !== undefined) return cached;
    const opened = open();
    keys.set(id, opened);
    return opened;
  };
};

// What a field is sealed or opened with: the person's key of a category, or of a fingerprint.
type SealingKey = (person: string, category: string) => Promise<PersonalKey>;
type OpeningKey = (person: string, fingerprint: string) => Promise<PersonalKey | null>;

// A value opened under a key a reseal superseded is held under the key in its place.
const keyedOf = (person: string, key: PersonalKey): KeyedPerson =>
  key.retained
    ? { person, fingerprint: heldFingerprint(key), retained: true }
    : { person, fingerprint: heldFingerprint(key) };

/**
 * The event store handlers write to and read from: personal fields go in encrypted with the key
 * of the person the event names, created on their first event, and come out decrypted, or as
 * `null` once the person's key is gone. So do those of a process's state, in the lifecycle events
 * that carry it. Below the upcasts, which see the fields as written.
 */
export const withPersonalData: WithPersonalDataFunction = ({
  eventStore,
  aggregates,
  processes,
  keys,
  moves = { keptAsMuch: async () => () => true, waits: async () => false },
  fenced = false,
}) => {
  const marksOf = (event: Pick<StoredEvent, "aggregateType" | "type">): PersonalMarks | null =>
    aggregates.byName[event.aggregateType]?.eventsByType[event.type]?.personal ?? null;

  // A person the state held under a key that is gone, or kept since where it was read in force,
  // was forgotten after the load: no key is created for what was decided on their old data, which
  // an append outside a transaction would leave behind.
  const checkReads = async (args: AppendArgs, person: string): Promise<void> => {
    if (args.persons === undefined) return;
    for (const { fingerprint, retained } of args.persons.filter((held) => held.person === person)) {
      if (fingerprint === null) continue;
      const found = await keys.find(person, fingerprint);
      if (found === null || (found.retainedSince !== null && retained !== true)) {
        throw new ForgottenSinceLoadError(args, person);
      }
    }
  };

  const keyInForce = async (person: string, category: string): Promise<PersonalKey> =>
    (await keys.held(person, category)) ?? keys.create(person, category);

  // A lifecycle event names the person its state names, as a domain event does: the append is
  // refused while they are restricted, and their export finds it.
  const sealedState = async (
    event: PendingEvent,
    process: string,
    key: SealingKey,
    touched: Set<string>,
    onHeld: (held: KeyedPerson) => void,
  ): Promise<PendingEvent> => {
    const state = lifecycleStateOf(event.payload);
    if (state === null) return event;
    refuseSealed({
      payload: state,
      subject: `State of process ${process} for ${event.aggregateId}`,
      writer: "handler",
    });
    const marks = processes.byName[process]?.personal ?? null;
    if (marks === null) return event;
    const owner = eventOwner({ aggregates, processes }, event);
    const sealed = await sealLifecycleEvent({
      process,
      marks,
      event,
      places: eventPlaces(aggregates, event),
      key: stateKeys({
        state,
        marks,
        keys,
        eventStore,
        keptAsMuch: moves.keptAsMuch,
        waits: (field, category) => moves.waits(`${owner}:${field}`, category),
        inForce: key,
        onHeld,
      }),
    });
    if (sealed.person !== null) touched.add(sealed.person);
    return sealed;
  };

  // The event names its person even when every marked field is absent: their export finds it by
  // `person`, and the append is refused while they are restricted.
  const sealed = async (
    event: PendingEvent,
    key: SealingKey,
    touched: Set<string>,
    onHeld: (held: KeyedPerson) => void,
    moved: readonly MovedValue[],
  ): Promise<PendingEvent> => {
    const process = processOfStream(event.aggregateType);
    if (process !== null) return sealedState(event, process, key, touched, onHeld);
    if (!isRecord(event.payload)) return event;
    refuseSealed({
      payload: event.payload,
      subject: `Event ${event.type} of ${event.aggregateType}:${event.aggregateId}`,
      writer: "handler",
    });
    const marks = marksOf(event);
    if (marks === null) return event;
    const person =
      marks.person === null ? event.aggregateId : personOf(event, event.payload, marks.person);
    touched.add(person);
    const places = eventPlaces(aggregates, event);
    const payload: Record<string, unknown> = { ...event.payload };
    for (const field of marks.fields) {
      const value = payload[field];
      if (value === undefined) continue;
      const category = fieldCategory(marks, field);
      payload[field] = await seal({
        key: await key(person, category),
        place: places(field).place,
        person,
        category,
        sealedIn: sealedInOf(moved, person, value),
        value,
      });
    }
    return { ...event, payload, person };
  };

  // `read` gets each person whose fields opened, with the key that opened them; `kept`, the
  // fields opened under a key a forgetting kept; `redacted`, those a redaction sealed for good;
  // `sealed`, every field that held an envelope.
  const openFields = async (
    fields: Readonly<Record<string, unknown>>,
    places: FieldPlaces,
    key: OpeningKey,
    read: Map<string, KeyedPerson>,
    kept: string[],
    redacted: string[],
    sealed: Record<string, EnvelopedField>,
  ): Promise<Record<string, unknown>> => {
    const unsealed: Record<string, unknown> = { ...fields };
    for (const field in fields) {
      const value = fields[field];
      if (!isSealed(value)) continue;
      const { person, redacted: gone, before } = (value as SealedValue).$personal;
      if (gone === true) redacted.push(field);
      const copy = await openCopy({ sealed: value as SealedValue, at: places(field), keyOf: key });
      sealed[field] = {
        person,
        category: categoryOf(value as SealedValue),
        ...(before === undefined ? {} : { before }),
        ...(copy === null ? {} : { key: heldFingerprint(copy.key) }),
        ...(copy === null || copy.sources.length === 0 ? {} : { sources: copy.sources }),
      };
      unsealed[field] = copy?.value ?? null;
      if (copy === null) continue;
      const under = [copy, ...copy.sources].map((one) => one.key);
      for (const held of under.map((one) => keyedOf(person, one))) {
        read.set(keyedPersonId(held), held);
      }
      if (under.some((one) => one.retained)) kept.push(field);
    }
    return unsealed;
  };

  // `placed` puts the fields opened back where `holder` sat in the payload.
  const open = async (
    event: StoredEvent,
    holder: Readonly<Record<string, unknown>>,
    placed: (open: Record<string, unknown>) => unknown,
    key: OpeningKey,
    opened: Map<string, KeyedPerson>,
  ): Promise<StoredEvent> => {
    const read = new Map<string, KeyedPerson>();
    const kept: string[] = [];
    const redacted: string[] = [];
    const sealed: Record<string, EnvelopedField> = {};
    const places = eventPlaces(aggregates, event);
    const fields = await openFields(holder, places, key, read, kept, redacted, sealed);
    for (const [id, held] of read) opened.set(id, held);
    const result = { ...event, payload: placed(fields) };
    openings.set(result, [...read.values()]);
    sealedForGood.set(result, redacted);
    sealedAsStored.set(result, redacted);
    envelopes.set(result, sealed);
    const marks = marksOf(event);
    if (marks !== null) marked.set(result, marks);
    if (kept.length > 0) {
      const hidden = {
        ...event,
        payload: placed({ ...fields, ...Object.fromEntries(kept.map((field) => [field, null])) }),
      };
      sealedForGood.set(hidden, redacted);
      sealedAsStored.set(hidden, redacted);
      envelopes.set(hidden, sealed);
      if (marks !== null) marked.set(hidden, marks);
      openings.set(
        hidden,
        [...read.values()].filter(({ retained }) => retained !== true),
      );
      hiddenRetained.set(result, hidden);
    }
    return result;
  };

  // The event as stored, marked as one the read could not open, for a reader that keeps those.
  const keptUnread = async (
    event: StoredEvent,
    opened: Promise<StoredEvent>,
  ): Promise<StoredEvent> => {
    try {
      return await opened;
    } catch (error) {
      if (!(error instanceof SealedElsewhereError)) throw error;
      return markUnread({ ...event }, { error });
    }
  };

  // Most events hold nothing sealed, and a batch is read once per subscriber per pass: such an
  // event comes back as it is, with no promise and no copy. Sealed fields sit at the top of a
  // domain event's payload, in the state of a process's lifecycle event.
  const unsealed = (
    event: StoredEvent,
    key: OpeningKey,
    opened: Map<string, KeyedPerson>,
  ): StoredEvent | Promise<StoredEvent> => {
    const { payload } = event;
    if (processOfStream(event.aggregateType) === null) {
      return isRecord(payload) && holdsSealed(payload)
        ? open(event, payload, (fields) => fields, key, opened)
        : event;
    }
    const state = lifecycleStateOf(payload) ?? {};
    return holdsSealed(state)
      ? open(event, state, (fields) => ({ ...(payload as object), state: fields }), key, opened)
      : event;
  };

  // `keepUnread`: an event that holds a value sealed elsewhere comes out marked, not rejected.
  const unsealedAll = (
    stored: readonly StoredEvent[],
    key: OpeningKey,
    opened: Map<string, KeyedPerson>,
    keepUnread: boolean,
  ): Promise<StoredEvent[]> => {
    const events = stored.map((event) => {
      const read = unsealed(event, key, opened);
      return keepUnread && read instanceof Promise ? keptUnread(event, read) : read;
    });
    return events.some((event) => event instanceof Promise)
      ? Promise.all(events)
      : Promise.resolve(events as StoredEvent[]);
  };

  const opening = (): OpeningKey => {
    const cache = keyCache<PersonalKey | null>();
    return (person, fingerprint) =>
      cache(person, fingerprint, () => keys.opened(person, fingerprint));
  };

  const fence = async (): Promise<number | undefined> =>
    fenced ? await eventStore.lastPosition() : undefined;

  const fencing = <Events extends readonly StoredEvent[]>(
    events: Events,
    position: number | undefined,
  ): Events => {
    if (position !== undefined)
      for (const event of events) stampFence(openedUnder(event), position);
    return events;
  };

  return {
    // The store checks, as it writes, that each person still holds the key their data was read or
    // is sealed under and is not restricted: either may have changed since this read the key. The
    // result carries the events as given, since the store holds them sealed.
    append: async ({ basis, moved = [], ...args }) => {
      const cache = keyCache<PersonalKey>();
      const persons = new Map<string, KeyedPerson>();
      for (const held of args.persons ?? []) persons.set(keyedPersonId(held), held);
      const seals = new Map<string, KeyedPerson>();
      for (const held of args.seals ?? []) seals.set(keyedPersonId(held), held);
      const touched = new Set(args.touches);
      const checked = new Map<string, Promise<void>>();
      const key: SealingKey = async (person, category) => {
        if (!checked.has(person)) checked.set(person, checkReads(args, person));
        await checked.get(person);
        const personal = await cache(person, category, () => keyInForce(person, category));
        const held = { person, fingerprint: personal.fingerprint };
        seals.set(keyedPersonId(held), held);
        return personal;
      };
      // One read in force stays so for the append to check, though a forgetting has kept it since.
      const onHeld = (held: KeyedPerson): void => {
        const id = keyedPersonId(held);
        if (!persons.has(id)) persons.set(id, held);
      };
      const events = await Promise.all(
        args.events.map((event) => sealed(event, key, touched, onHeld, moved)),
      );
      // A basis of article 18(2) opens every restriction, so the store has none to check.
      const opens = opensRequested(basis);
      const appended = await eventStore.append({
        ...args,
        events,
        persons: opens ? [...persons.values(), ...seals.values()] : [...persons.values()],
        touches: opens ? [] : [...touched],
        seals: opens ? [] : [...seals.values()],
      });
      return {
        ...appended,
        events: appended.events.map((event, index) => ({
          ...event,
          // The store hands back one event per event given, in order.
          payload: (args.events[index] as PendingEvent).payload,
        })),
      };
    },
    load: async (args) => {
      const position = await fence();
      const loaded = await eventStore.load(args);
      const key = opening();
      const opened = new Map<string, KeyedPerson>();
      const events = fencing(
        await unsealedAll(loaded.events, key, opened, keepsUnread(args)),
        position,
      );
      return { ...loaded, events, opened: [...opened.values()] };
    },
    readOne: async (args) => {
      if (asksStored(args)) return eventStore.readOne(args);
      const position = await fence();
      const event = await eventStore.readOne(args);
      if (event === null) return null;
      const read = await unsealedAll([event], opening(), new Map(), keepsUnread(args));
      return fencing(read, position)[0] as StoredEvent;
    },
    readAll: async (args) => {
      const position = await fence();
      const key = opening();
      const ignored = new Map<string, KeyedPerson>();
      return fencing(
        await unsealedAll(await eventStore.readAll(args), key, ignored, keepsUnread(args)),
        position,
      );
    },
    readByPerson: async (args) => {
      const position = await fence();
      const key = opening();
      const ignored = new Map<string, KeyedPerson>();
      return fencing(
        await unsealedAll(await eventStore.readByPerson(args), key, ignored, keepsUnread(args)),
        position,
      );
    },
    firstPositions: (persons) => eventStore.firstPositions(persons),
    loadMany: async (args) => {
      const position = await fence();
      const key = opening();
      const ignored = new Map<string, KeyedPerson>();
      const loaded = new Map<string, readonly StoredEvent[]>();
      for (const [id, events] of await eventStore.loadMany(args)) {
        loaded.set(id, fencing(await unsealedAll(events, key, ignored, false), position));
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
    // Written as given: whoever reseals an event has sealed its payload already.
    reseal: (events) => eventStore.reseal(events),
  };
};

export interface HidingRetainedFunction {
  (eventStore: EventStore): EventStore;
}

/**
 * The event store as work that names no basis for what a forgetting kept loads from it: those
 * fields read as `null`, and their keys are not among what it opened.
 */
export const hidingRetained: HidingRetainedFunction = (eventStore) => ({
  ...eventStore,
  load: async (args) => {
    const loaded = await eventStore.load(args);
    return {
      ...loaded,
      events: loaded.events.map(withoutRetained),
      ...(loaded.opened === undefined
        ? {}
        : { opened: loaded.opened.filter(({ retained }) => retained !== true) }),
    };
  },
});
