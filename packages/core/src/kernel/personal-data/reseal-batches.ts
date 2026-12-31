import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore, ResealedEvent, ResealedFrom } from "../../adapter/storage/event-store.ts";
import type { IdempotencyRecord } from "../../adapter/storage/idempotency-store.ts";
import { type KeyedPerson, keyedPersonId } from "../../adapter/storage/personal-key-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import { SealedElsewhereError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { isRetiredType } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { keepingUnread, readOrThrow, unreadOf } from "../aggregate/unread.ts";
import {
  letterCommandOf,
  type StoredCommand,
  scheduledCommandOf,
} from "../command/stored-commands.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import {
  foldProcess,
  PROCESS_EVENTS,
  processAggregateType,
  processOfStream,
  unreadStatePerson,
} from "../process/lifecycle.ts";
import { recordSealedClear, recordSealedForGood } from "../read-model/settled-scrubs.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { keepsAsMuch, walkedAhead } from "./accepted-declaration.ts";
import { openAnswer } from "./answers.ts";
import type { AtRestSealer } from "./at-rest.ts";
import type { PersonalCategories } from "./categories.ts";
import {
  type CommandRewrite,
  type CommandRewritePlan,
  type LeftCommand,
  planCommandRewrite,
  type RewrittenCommand,
  rewriteCommand,
} from "./command-rewrite.ts";
import { type KeyOfFunction, openCommandPayload, sealedKeys } from "./commands.ts";
import { isSealed, type PersonalKey } from "./crypto.ts";
import { isEarlierAnswer } from "./earlier-answers.ts";
import { endedCommandId } from "./ended-moves.ts";
import type { EndedTold } from "./ended-told.ts";
import { sealUnderAll } from "./errors.ts";
import { envelopesIn } from "./event-store.ts";
import { commandOwner, eventOwner, STORED_AT } from "./field-categories.ts";
import {
  addHeld,
  commandAt,
  createHoldingOpen,
  type HeldMoves,
  type HoldingOpen,
  heldAt,
  movesElsewhere,
  recordAt,
  rewriteWaitsFor,
  sealedBeforeIn,
  waitsBehindIn,
} from "./held-moves.ts";
import { holdsCommand } from "./held-records.ts";
import { fieldCategory } from "./marks.ts";
import { personOfEvent } from "./persons.ts";
import { commandPlaces, eventPlaces, letterPlaces } from "./places.ts";
import { lifecycleStateOf, statePersonOf } from "./process-state.ts";
import type { RetentionDueFunction } from "./reconciliation.ts";
import {
  type ChosenKey,
  type ClearInFunction,
  type ClearInPlace,
  type ClearWasFunction,
  createResealKeys,
  type FieldToSeal,
  needsUpcastRewrite,
  type OpenedReseal,
  type OpenSealedFunction,
  planEventReseal,
  planPayloadReseal,
  planUpcastReseal,
  type ResealKeys,
  type ResealPlan,
  type SealedBefore,
  type SealedIn,
  type UpcastPlan,
  type UpcastRewriteArgs,
} from "./resealing.ts";
import { unlessElsewhere } from "./sealed-place.ts";
import { marksAgree, type StoredMarks, storedMarksOf } from "./stored-marks.ts";
import type { PersonalKeyWrapping } from "./wrapped-keys.ts";

/**
 * An event left as stored, unwritten, its upcasts throwing on what it holds, and what they threw.
 */
export interface UnreadEvent {
  readonly event: StoredEvent;
  readonly error: unknown;
}

/**
 * What resealing a batch did: how many records it resealed, how many of them under a key no store
 * keeps, and how many it could not seal, with the types of the last two.
 */
export interface Sealed {
  readonly resealed: number;
  readonly discarded: number;
  readonly unsealable: number;
  // Events written again by another since they were read, left as that wrote them.
  readonly left: number;
  readonly discardedTypes: ReadonlySet<string>;
  readonly unsealableTypes: ReadonlySet<string>;
  readonly unread: readonly UnreadEvent[];
  // Values left where they are, as their move waits.
  readonly held: HeldMoves | null;
}

export const NOTHING_SEALED: Sealed = {
  resealed: 0,
  discarded: 0,
  unsealable: 0,
  left: 0,
  discardedTypes: new Set(),
  unsealableTypes: new Set(),
  unread: [],
  held: null,
};

export interface AddSealedFunction {
  (a: Sealed, b: Sealed): Sealed;
}

export const addSealed: AddSealedFunction = (a, b) => ({
  resealed: a.resealed + b.resealed,
  discarded: a.discarded + b.discarded,
  unsealable: a.unsealable + b.unsealable,
  left: a.left + b.left,
  discardedTypes: new Set([...a.discardedTypes, ...b.discardedTypes]),
  unsealableTypes: new Set([...a.unsealableTypes, ...b.unsealableTypes]),
  unread: [...a.unread, ...b.unread],
  held: addHeld(a.held, b.held),
});

/**
 * In a copy restored, the category the database it was taken from has what the copy holds in the
 * clear of a field in, or had it in at `asked`, by its id and when it was written, `undefined` for
 * the one the field is marked in. A batch given it seals those values alone, there, whatever shape
 * they are stored in, and leaves the rest to the one that follows.
 */
export interface ClearPlaces {
  (id: string, held: ClearHeld, asked?: string): string | undefined;
}

// What holds a value in the clear: when and where it was written, and whether it is in the shape it
// was written in for sure, as nothing tells whether one in a later shape was in another before.
// `olderNames` are those it holds, once its shape is not the current one.
interface ClearHeld {
  readonly written: string;
  readonly position: number;
  readonly asWritten: boolean;
  readonly olderNames: readonly string[];
}

// What holds the fields of an event: for one of a process, the state it carries.
const fieldsOf = ({ aggregateType, payload }: StoredEvent): unknown =>
  processOfStream(aggregateType) !== null && isRecord(payload) ? payload.state : payload;

const namesIn = (held: unknown): readonly string[] => (isRecord(held) ? Object.keys(held) : []);

const clearInOf = (
  clear: ClearPlaces | undefined,
  owner: () => string | null,
  held: ClearHeld,
): ClearInFunction | undefined =>
  clear === undefined ? undefined : (field, asked) => clear(`${owner()}:${field}`, held, asked);

export interface ResealBatches {
  /**
   * Seals in place what the events, as the store holds them, keep in the clear of fields marked
   * now; with `rewrite`, first writes in its current shape, sealed, each event of a marked type
   * stored in an older one, but one its upcasts throw on, left unwritten and counted unread. A
   * retired type's are sealed as `marks`, the sets the store recorded as the caller read them last.
   * An event written again since it was read, or of a retired type whose sets the store holds
   * otherwise by the time its person's transaction opens, is left as it is now.
   */
  events(
    events: readonly StoredEvent[],
    rewrite: boolean,
    marks: StoredMarks,
    clear?: ClearPlaces,
  ): Promise<Sealed>;
  /**
   * The same for the payloads of scheduled commands; with `rewrite`, first writes in its current
   * shape, sealed, each one of a marked command stored in an older one, as `planCommandRewrite`
   * says, and leaves it, counted as left, when it says the command stays as stored. Without it, and for one
   * newer code stored, an entry in another shape than its command's is left as it is. `started` is
   * when the first pass under these marks ran, in milliseconds.
   */
  commands(
    entries: readonly ScheduledCommand[],
    started: number,
    rewrite: boolean,
    clear?: ClearPlaces,
  ): Promise<Sealed>;
  /**
   * The same for dead letters: a scheduled letter's payload, as `commands` with `rewrite`, and its
   * error text, and the error text of a policy or process letter that failed before `started`, in
   * milliseconds, whose work names someone now, as `marks` name them for a retired type.
   */
  letters(
    letters: readonly StoredDeadLetter[],
    started: number,
    marks: StoredMarks,
    rewrite: boolean,
    clear?: ClearPlaces,
  ): Promise<Sealed>;
  /**
   * Erases each remembered answer sealed under other marks than these, or that no key opens any
   * more: whom it quotes, and what, the marks of its day said, so no forgetting under these
   * reaches it. One kept in the clear, by the caller's key itself, is erased and filed under the
   * key's HMAC. Resolves to how many it erased, as resealed.
   */
  answers(records: readonly IdempotencyRecord[], now: Date): Promise<Sealed>;
}

export interface CreateResealBatchesArgs {
  /**
   * The store as written.
   */
  readonly storage: Pick<Storage, "transact" | "eventStore" | "personalKeys" | "idempotencyStore">;
  /**
   * The events as handlers read them, opened and upcast: what a process routes an event by, and
   * the state of its instance.
   */
  readonly reading: Pick<EventStore, "readOne" | "load">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly wrapping: PersonalKeyWrapping;
  /**
   * What answers that name nobody are sealed under and keys are filed by.
   */
  readonly atRest: AtRestSealer | null;
  /**
   * The fingerprint of the marks it seals for, as `marksFingerprint` names them: what an answer
   * sealed under them names.
   */
  readonly marks: string;
  readonly logger: Logger;
  /**
   * Whether a person an event names only once it is resealed has that event recorded as their
   * last activity, for a retention.
   */
  readonly recordsActivity: boolean;
  // Told once a transaction that sealed values for good committed.
  readonly sealedForGood?: () => void;
  // What the code declares, which tells the moves that wait for an operator; none without.
  readonly categories?: PersonalCategories;
  readonly due?: RetentionDueFunction;
  readonly told?: EndedTold | undefined;
  // The instance walking.
  readonly instance?: string | undefined;
}

export interface CreateResealBatchesFunction {
  (args: CreateResealBatchesArgs): ResealBatches;
}

interface Owned<Item> {
  readonly person: string;
  readonly item: Item;
  // Others whose keys the work reads besides the person's.
  readonly others?: readonly string[];
}

interface LetterPlan {
  readonly letter: StoredDeadLetter;
  // Whom the letter names once resealed.
  readonly person: string;
  readonly payload: ResealPlan<Record<string, unknown>> | null;
  // In place of `payload`, for a scheduled letter stored in an older shape than its command's.
  readonly rewrite: CommandRewrite | null;
  // Whether the text of its error is sealed too: it is in the clear and the work names someone
  // now.
  readonly text: boolean;
  // Whom the state of a process letter's instance names besides, whose keys seal the text around
  // what it is sealed under: the step read their state.
  readonly statePerson: string | null;
}

const qualified = (event: StoredEvent): string => `${event.aggregateType}.${event.type}`;

// Where a value a stored command or a dead letter holds is left: past every event.
const STORES_ONLY = Number.POSITIVE_INFINITY;

// What of a letter its reseal writes again, compared as read twice from one store.
const payloadHeld = ({ payload, schemaVersion }: StoredDeadLetter): string =>
  JSON.stringify([payload ?? null, schemaVersion ?? null]);

const textHeld = ({ person, errorMessage, errorStack }: StoredDeadLetter): string =>
  JSON.stringify([person, errorMessage, errorStack ?? null]);

const mergedPersons = (
  persons: readonly KeyedPerson[],
  added: readonly KeyedPerson[],
): readonly KeyedPerson[] => {
  const merged = new Map(persons.map((held) => [keyedPersonId(held), held]));
  for (const held of added) merged.set(keyedPersonId(held), held);
  return [...merged.values()];
};

export interface Chosen {
  readonly keys: ReadonlyMap<string, PersonalKey>;
  readonly discarded: boolean;
}

export interface ChosenForFunction {
  (
    sealing: readonly FieldToSeal[],
    before: (sealing: FieldToSeal) => Promise<SealedBefore | undefined>,
    choose: (
      category: string,
      before: SealedBefore | undefined,
      was: ClearWasFunction | undefined,
    ) => Promise<ChosenKey>,
    waiting?: ReadonlyMap<string, string>,
  ): Promise<Chosen>;
}

// The key of each value a plan seals, chosen by `choose`: in the category its field is marked in, or
// in the one it is `waiting` in.
export const chosenFor: ChosenForFunction = async (sealing, before, choose, waiting) => {
  const keys = new Map<string, PersonalKey>();
  let discarded = false;
  for (const value of sealing) {
    const there = waiting?.get(value.field);
    const chosen = await choose(there ?? value.category, await before(value), value.was);
    const { category = there } = chosen.key;
    keys.set(value.field, category === undefined ? chosen.key : { ...chosen.key, category });
    discarded ||= chosen.discarded;
  }
  return { keys, discarded };
};

export interface KeyOfChosenFunction {
  (chosen: Chosen): (field: string) => PersonalKey;
}

// A plan seals the fields it names alone, each of which a key was chosen for.
export const keyOfChosen: KeyOfChosenFunction =
  ({ keys }) =>
  (field) =>
    keys.get(field) as PersonalKey;

export interface PersonsAfterFunction {
  (
    persons: readonly KeyedPerson[] | undefined,
    person: string,
    payload: Readonly<Record<string, unknown>>,
    sealing: readonly FieldToSeal[],
  ): readonly KeyedPerson[];
}

// Whom a resealed payload names: who it named before, and the person under the keys its values
// are sealed under now, but for a key a moved value left that none of its values is under any more.
export const personsAfter: PersonsAfterFunction = (persons, person, payload, sealing) => {
  const sealedUnder = Object.values(payload)
    .filter(isSealed)
    .filter(({ $personal }) => $personal.person === person)
    .map(({ $personal }) => $personal.key);
  const left = new Set<string | null>(sealing.flatMap(({ from }) => from));
  return mergedPersons(
    (persons ?? []).filter((held) => held.person !== person || !left.has(held.fingerprint)),
    sealedUnder.map((fingerprint) => ({ person, fingerprint })),
  );
};

// The same for a payload written again in its current shape, whose every sealed value is told.
const personsRewritten = (
  persons: readonly KeyedPerson[] | undefined,
  { leaving }: CommandRewrite,
  { sealedFor }: RewrittenCommand,
): readonly KeyedPerson[] =>
  mergedPersons(
    (persons ?? []).filter(({ fingerprint }) => fingerprint === null || !leaving.has(fingerprint)),
    sealedFor,
  );

// What the event held as read: the store writes it again only while it still holds it.
const fromOf = (event: StoredEvent): ResealedFrom => ({
  payload: event.payload,
  schemaVersion: event.metadata.schemaVersion,
});

const unsealable = (count: number, types: Iterable<string>): Sealed => ({
  ...NOTHING_SEALED,
  unsealable: count,
  unsealableTypes: new Set(types),
});

// A category a value held in the clear may go in, and the field it gives there: none for one made of
// sealed values too, which goes with them, where they wait.
interface GoesIn {
  readonly category: string;
  readonly giving?: FieldToSeal;
}

const goesIn = (value: FieldToSeal, waiting: string | undefined): readonly GoesIn[] =>
  value.from.length === 0
    ? [{ category: waiting ?? value.category, giving: value }]
    : [...new Set(value.sealedIn)].map((category) => ({ category }));

// Leaves where it is a value sealed elsewhere, as one whose key is gone, and tells `met`.
const leavingElsewhere =
  (open: OpenSealedFunction, met: (error: SealedElsewhereError) => void): OpenSealedFunction =>
  (...args) =>
    unlessElsewhere(open(...args), met);

// The plan that rewrites an event stored in an older shape, left out for any other and for one its
// upcasts cannot read, whose fields are those it is stored under.
const readInOlderShape = (args: UpcastRewriteArgs): UpcastPlan | undefined => {
  try {
    const plan = planUpcastReseal(args);
    return plan === null || plan === "unsealable" || "bare" in plan ? undefined : plan;
  } catch {
    return undefined;
  }
};

// What gives several fields moves with none of them alone: only once the event is rewritten.
const splitsOf = async (
  plan: UpcastPlan,
  open: OpenSealedFunction,
): Promise<ReadonlySet<string> | undefined> => {
  const opened = await openedOrUnread(plan, open);
  return opened === null || "unread" in opened ? undefined : opened.splits;
};

export interface OpenedOrUnreadFunction {
  <Payload>(
    plan: ResealPlan<Payload> & { readonly schemaVersion?: number },
    open: OpenSealedFunction,
  ): Promise<OpenedReseal<Payload> | { readonly unread: unknown } | null>;
}

// A plan that writes its event in its current shape fails, but through `open`, on what its upcasts
// throw on what the event holds, opened: that event is left as stored, the rest of the batch sealed.
// So is one that holds a value sealed elsewhere, which its current shape would be written without.
export const openedOrUnread: OpenedOrUnreadFunction = async (plan, open) => {
  if (plan.schemaVersion === undefined) return plan.opened(open);
  const opening = { failed: false };
  try {
    return await plan.opened(async (sealed, at) => {
      try {
        return await open(sealed, at);
      } catch (error) {
        opening.failed = true;
        throw error;
      }
    });
  } catch (error) {
    if (opening.failed && !(error instanceof SealedElsewhereError)) throw error;
    return { unread: error };
  }
};

export const createResealBatches: CreateResealBatchesFunction = ({
  storage,
  reading,
  aggregates,
  processes,
  wrapping,
  atRest,
  marks,
  logger,
  recordsActivity,
  sealedForGood,
  categories = null,
  due,
  told: endedTold,
  instance,
}) => {
  // The answers found sealed under these marks, by key and expiry, which a record put again
  // after it expired changes: each is opened once, and forgotten once it expires.
  const current = new Map<string, number>();
  const outside = wrapping.over(storage.personalKeys);

  const warnElsewhere =
    (fields: Readonly<Record<string, unknown>>) =>
    (error: SealedElsewhereError): void =>
      logger.warn("a sealed value does not open where it is stored; it stays as it is", {
        ...fields,
        error,
      });

  const commandOwnerOf = ({ type }: StoredCommand): string | null => {
    const of = aggregates.commandLineage.get(type);
    return of === undefined ? null : commandOwner(of);
  };

  const commandHeld = (
    { type, timestamp, schemaVersion }: StoredCommand,
    payload: unknown,
  ): ClearHeld => ({
    written: timestamp,
    position: STORED_AT,
    asWritten: schemaVersion === 1,
    olderNames:
      schemaVersion < (aggregates.commandLineage.get(type)?.command.schemaVersion ?? 0)
        ? namesIn(payload)
        : [],
  });

  // Whether a move the rewrite of a stored command would make waits, or is of a field the database
  // has elsewhere.
  const holdsRewrite = async (
    transaction: Pick<StorageTransaction, "acceptedDeclaration" | "personalKeys">,
    stored: StoredCommand,
    payload: unknown,
    { sealing }: CommandRewrite,
  ): Promise<boolean> =>
    (await rewriteWaitsFor(
      transaction,
      categories,
      payload,
      sealing.map(({ category }) => category),
    )) !== null ||
    (categories !== null &&
      (await movesElsewhere(transaction, commandOwnerOf(stored), payload, sealing))) ||
    (await waitsBehindIn(transaction, {
      owner: commandOwnerOf(stored),
      written: stored.timestamp,
      holder: payload,
      // One made of nothing sealed goes by no sealed value.
      sealing: sealing.filter(({ from }) => from.length > 0),
    })) !== null;

  // Whether the event, as stored, holds a value its marks of today move to another category whose
  // move waits, as `holding` tells it.
  const holdsMoveIn = async (
    event: StoredEvent,
    holding: HoldingOpen,
    transaction: Pick<StorageTransaction, "acceptedDeclaration">,
  ): Promise<boolean> => {
    const process = processOfStream(event.aggregateType);
    const marks =
      process === null
        ? aggregates.byName[event.aggregateType]?.eventsByType[event.type]?.personal
        : processes.byName[process]?.personal;
    const held =
      process === null ? event.payload : isRecord(event.payload) ? event.payload.state : undefined;
    if (marks === undefined || marks === null || !isRecord(held)) return false;
    const places = eventPlaces(aggregates, event);
    for (const field of marks.fields) {
      const value = held[field];
      if (isSealed(value)) {
        await holding.open(value, places(field), fieldCategory(marks, field), field);
      }
    }
    return (
      holding.held() ||
      (await rewriteWaitsFor(
        transaction,
        categories,
        held,
        marks.fields.map((field) => fieldCategory(marks, field)),
      )) !== null
    );
  };

  // The categories, from the one that keeps the most: fewer keep as much as that one.
  const fromTheLongest = async (
    transaction: Pick<StorageTransaction, "acceptedDeclaration">,
    marked: PersonalCategories,
    among: readonly string[],
  ): Promise<readonly string[]> => {
    const declaration = await transaction.acceptedDeclaration.get();
    const keeping = (from: string): number =>
      among.filter((into) => keepsAsMuch({ declaration, categories: marked, from, into })).length;
    return among.toSorted((a, b) => keeping(a) - keeping(b));
  };

  // In a copy restored, the values it holds in the clear, by their field, that the database it was
  // taken from had sealed by now where their move waits, with where: the category that keeps the
  // most, for one made of several.
  const waitingInTheClear = async (
    transaction: Pick<StorageTransaction, "acceptedDeclaration">,
    sealing: readonly FieldToSeal[],
    before: (sealing: FieldToSeal) => Promise<SealedBefore>,
  ): Promise<ReadonlyMap<string, string>> => {
    const waiting = new Map<string, string>();
    if (categories === null) return waiting;
    for (const value of sealing) {
      const all = (await before(value)).clearNow?.() ?? [];
      const [there] = await fromTheLongest(transaction, categories, [...new Set(all)]);
      if (there !== undefined && there !== value.category) waiting.set(value.field, there);
    }
    return waiting;
  };

  // What an event that stays in an older shape holds in the clear, sealed where it is: of the
  // categories a value may go in, in the one kept the most of those no forgetting has reached.
  // `null` for none.
  const sealedInPlace = async (
    transaction: Pick<StorageTransaction, "acceptedDeclaration">,
    clear: ClearInPlace | undefined,
    waiting: ReadonlyMap<string, string>,
    choose: (goes: GoesIn) => Promise<ChosenKey>,
  ): Promise<{
    readonly payload: unknown;
    readonly discarded: boolean;
    readonly kept: boolean;
  } | null> => {
    if (categories === null || clear === undefined || clear.giving.size === 0) return null;
    const sealing = new Map<string, SealedIn>();
    let discarded = false;
    let kept = false;
    for (const [name, giving] of clear.giving) {
      const all = giving.flatMap((value) => goesIn(value, waiting.get(value.field)));
      const longest = await fromTheLongest(
        transaction,
        categories,
        all.map(({ category }) => category),
      );
      const [first, ...rest] = all.toSorted(
        (a, b) => longest.indexOf(a.category) - longest.indexOf(b.category),
      );
      let goes = first as GoesIn;
      let chosen = await choose(goes);
      for (const next of rest) {
        if (!chosen.discarded) break;
        goes = next;
        chosen = await choose(goes);
      }
      sealing.set(name, { category: goes.category, key: chosen.key });
      discarded ||= chosen.discarded;
      kept ||= chosen.key.retained === true;
    }
    return { payload: await clear.seal(sealing), discarded, kept };
  };

  // Each person's records go in a transaction of their own, with every key they hold unwrapped
  // beforehand, those a reseal superseded too: a store that runs its transactions one at a time,
  // behind the append lock on PostgreSQL, waits on one person's seals at most, never on a remote
  // key service, but for the one wrap a person without a key needs. Which key each value takes
  // is settled inside, so one that does not unwrap stops the batch ahead, whatever it seals.
  const perPerson = async <Item>(
    owned: readonly Owned<Item>[],
    work: (
      items: readonly Item[],
      transaction: StorageTransaction,
      keys: ResealKeys,
    ) => Promise<Sealed>,
  ): Promise<Sealed> => {
    const byPerson = new Map<
      string,
      { readonly items: readonly Item[]; readonly others: readonly string[] }
    >();
    for (const { person, item, others = [] } of owned) {
      const held = byPerson.get(person);
      byPerson.set(person, {
        items: [...(held?.items ?? []), item],
        others: [...(held?.others ?? []), ...others],
      });
    }
    let sealed = NOTHING_SEALED;
    for (const [person, { items, others }] of byPerson) {
      await outside.heldAllOf([person, ...others]);
      const committed = await storage.transact(async (transaction) => {
        const keys = createResealKeys({
          transaction,
          keys: wrapping.over(transaction.personalKeys),
          ...(due === undefined ? {} : { due }),
          told: endedTold,
          instance,
        });
        const sealed = await work(items, transaction, keys);
        await keys.noteMoves();
        return sealed;
      });
      if (committed.discardedTypes.size > 0) sealedForGood?.();
      sealed = addSealed(sealed, committed);
    }
    return sealed;
  };

  // A retired type's events are sealed as the sets the store recorded, read before; the
  // transaction that seals them runs one at a time with the one a walk records its sets sealed in,
  // so it reads them again: one that sealed under another of them alone since changes how they
  // seal, and they are left to be read again. Every set is read, since a type's are those of every
  // name of its lineage, in the one order the store recorded them in.
  const plannedUnder = async (
    transaction: StorageTransaction,
    marks: StoredMarks,
    events: readonly StoredEvent[],
  ): Promise<boolean> => {
    const types = new Map<string, { readonly aggregateType: string; readonly type: string }>();
    for (const { aggregateType, type } of events) {
      if (!isRetiredType(aggregates, aggregateType, type)) continue;
      types.set(JSON.stringify([aggregateType, type]), { aggregateType, type });
    }
    if (types.size === 0) return true;
    const now = storedMarksOf(await transaction.eventStore.marksOf(), aggregates);
    return [...types.values()].every(({ aggregateType, type }) =>
      marksAgree({ read: marks, now, aggregateType, type }),
    );
  };

  const events = async (
    batch: readonly StoredEvent[],
    rewrite: boolean,
    marks: StoredMarks,
    clear?: ClearPlaces,
  ): Promise<Sealed> => {
    const marked = { ...aggregates, storedMarks: marks };
    const owned: Owned<{
      event: StoredEvent;
      plan: ResealPlan<unknown> & { readonly schemaVersion?: number };
      // For one sealed as stored, though its shape is an older one: the plan that rewrites it.
      older?: UpcastPlan | undefined;
    }>[] = [];
    const nameless: StoredEvent[] = [];
    const bare: ResealedEvent[] = [];
    const unread: UnreadEvent[] = [];
    for (const event of batch) {
      let upcast: ReturnType<typeof planUpcastReseal> = null;
      try {
        upcast = rewrite ? planUpcastReseal({ event, aggregates: marked }) : null;
      } catch (error) {
        unread.push({ event, error });
        continue;
      }
      const plan =
        upcast ??
        planEventReseal({
          event,
          aggregates: marked,
          processes,
          clearIn: clearInOf(clear, () => eventOwner({ aggregates, processes }, event), {
            written: event.timestamp,
            position: event.position,
            asWritten: event.metadata.schemaVersion === 1,
            olderNames: needsUpcastRewrite({ event, aggregates }) ? namesIn(fieldsOf(event)) : [],
          }),
        });
      if (plan === "unsealable") nameless.push(event);
      else if (plan !== null && "bare" in plan) {
        bare.push({
          position: event.position,
          payload: plan.bare,
          person: null,
          schemaVersion: plan.schemaVersion,
          from: fromOf(event),
        });
      } else if (plan !== null) {
        const older = rewrite ? undefined : readInOlderShape({ event, aggregates: marked });
        owned.push({ person: plan.person, item: { event, plan, older } });
        if (plan.unsealable === true) nameless.push(event);
      }
    }
    // Read before any key: a forgetting after it reached none of the copies of what these seal.
    const head = owned.length === 0 ? 0 : await storage.eventStore.lastPosition();
    // Nobody is named: no forgetting can reach them, so no person's key is read first.
    const bareLeft =
      bare.length === 0
        ? []
        : await storage.transact((transaction) => transaction.eventStore.reseal(bare));
    const sealed = await perPerson(owned, async (items, transaction, keys) => {
      const planned = items.map(({ event }) => event);
      if (!(await plannedUnder(transaction, marks, planned))) {
        return { ...NOTHING_SEALED, left: items.length };
      }
      const discardedTypes = new Set<string>();
      const moved: { readonly id: string; readonly into: string; readonly position: number }[] = [];
      const resealed = [];
      const unreadOfPerson: UnreadEvent[] = [];
      let held: HeldMoves | null = null;
      for (const { event, plan, older } of items) {
        const holding = createHoldingOpen({
          transaction,
          categories,
          open: keys.open,
          owner: () => eventOwner({ aggregates, processes }, event),
        });
        const hold = async (whole: boolean): Promise<void> => {
          const { position } = event;
          const at = await heldAt(transaction);
          held = addHeld(held, {
            position,
            at,
            ...(whole ? { whole: position, wholes: new Set([position]) } : {}),
          });
        };
        const leaving = leavingElsewhere(holding.open, warnElsewhere({ eventId: event.id }));
        // Rewritten in its current shape, an event is sealed anew whole. One that waits stays, and
        // what it holds in the clear is sealed where it is, so a forgetting reaches it meanwhile.
        const moves =
          plan.schemaVersion !== undefined &&
          (await holdsMoveIn(event, { ...holding, open: leaving }, transaction));
        const splits = older && (await splitsOf(older, leaving));
        const opened = await openedOrUnread(
          plan,
          plan.schemaVersion !== undefined
            ? holding.open
            : async (sealed, at, into, field) =>
                into !== undefined && field !== undefined && splits?.has(field)
                  ? null
                  : leaving(sealed, at, into, field),
        );
        const holds =
          moves ||
          (plan.schemaVersion !== undefined &&
            opened !== null &&
            !("unread" in opened) &&
            (await waitsBehindIn(transaction, {
              owner: eventOwner({ aggregates, processes }, event),
              written: event.timestamp,
              holder: fieldsOf(event),
              sealing: opened.sealing,
            })) !== null);
        const before = sealedBeforeIn(
          transaction,
          () => eventOwner({ aggregates, processes }, event),
          recordAt(event),
        );
        const waiting =
          plan.schemaVersion === undefined || opened === null || "unread" in opened
            ? new Map<string, string>()
            : await waitingInTheClear(transaction, opened.sealing, before);
        if (holds) await hold(true);
        else if (holding.held() || waiting.size > 0) await hold(false);
        if (opened !== null && "unread" in opened) {
          unreadOfPerson.push({ event, error: opened.unread });
          continue;
        }
        if (opened === null) continue;
        const choose: Parameters<ChosenForFunction>[2] = (category, sealed, was) =>
          keys.event(plan.person, category, event.position, sealed, was);
        if (holds) {
          const clear = opened.inPlace?.();
          if (clear !== undefined && clear.left.size > 0) {
            logger.warn(
              "an event stored in an older shape keeps in the clear, until the move it waits for is accepted, what a forgetting would take with a field nothing marks, or leave as a null its upcasts throw on",
              { eventId: event.id, fields: [...clear.left.keys()] },
            );
          }
          const inPlace = await sealedInPlace(
            transaction,
            clear,
            waiting,
            async ({ category, giving }) =>
              choose(category, giving && (await before(giving)), giving?.was),
          );
          if (inPlace === null) continue;
          resealed.push({
            event,
            person: plan.person,
            moved: [],
            written: {
              position: event.position,
              payload: inPlace.payload,
              person: plan.person,
              from: fromOf(event),
            },
            discarded: inPlace.discarded,
            clear: true,
            kept: inPlace.kept,
          });
          continue;
        }
        if (opened.guessed !== undefined) {
          logger.warn(
            "the upcasts of an event a redaction reached in an older shape do not tell which fields of its current shape what it sealed gives: every marked field left null is sealed for good",
            { eventId: event.id, fields: opened.guessed },
          );
        }
        const chosen = await chosenFor(opened.sealing, before, choose, waiting);
        resealed.push({
          event,
          person: plan.person,
          moved: opened.sealing.filter(({ from }) => from.length > 0),
          written: {
            position: event.position,
            payload: await opened.seal(keyOfChosen(chosen)),
            person: plan.person,
            ...(plan.schemaVersion === undefined ? {} : { schemaVersion: plan.schemaVersion }),
            from: fromOf(event),
          },
          discarded: chosen.discarded,
          clear: opened.sealing.some(({ from }) => from.length === 0),
          kept: opened.sealing.some(
            ({ from, field }) => from.length === 0 && chosen.keys.get(field)?.retained === true,
          ),
        });
      }
      const left = new Set(
        resealed.length === 0
          ? []
          : await transaction.eventStore.reseal(resealed.map(({ written }) => written)),
      );
      const done = resealed.filter(({ event }) => !left.has(event.position));
      await keys.noteMoves(
        new Set(resealed.flatMap(({ event }) => (left.has(event.position) ? [event.id] : []))),
      );
      const streams = new Map<string, StoredEvent>();
      for (const { event, person, discarded, moved: sealing } of done) {
        if (discarded) discardedTypes.add(qualified(event));
        const owner = sealing.length === 0 ? null : eventOwner({ aggregates, processes }, event);
        for (const { field, category } of owner === null ? [] : sealing) {
          moved.push({ id: `${owner}:${field}`, into: category, position: event.position });
        }
        streams.set(`${event.aggregateType}:${event.aggregateId}`, event);
        if (recordsActivity && event.person === null) {
          await transaction.persons.record({
            person,
            position: event.position,
            lastActiveAt: event.timestamp,
            forgottenAt: null,
          });
        }
      }
      if (moved.length > 0) {
        const told = walkedAhead(await transaction.acceptedDeclaration.get(), moved, instance);
        if (told !== null) await transaction.acceptedDeclaration.put(told);
      }
      // With the values, so a read model that projected them in the clear is never left serving
      // them for a crash in between.
      if (discardedTypes.size > 0) {
        await recordSealedForGood({
          checkpoints: transaction.checkpointStore,
          types: [...discardedTypes],
        });
      }
      // The rebuild a seal for good asks for reads these sealed too.
      const clearTypes = new Set(
        done.flatMap(({ clear, event }) => {
          const type = qualified(event);
          return clear && !discardedTypes.has(type) ? [type] : [];
        }),
      );
      if (clearTypes.size > 0) {
        await recordSealedClear({
          checkpoints: transaction.checkpointStore,
          types: [...clearTypes],
          head,
          kept: new Set(done.flatMap(({ kept, event }) => (kept ? [qualified(event)] : []))),
        });
      }
      // A snapshot folded from what was in the clear names nobody a forget would remove it for.
      for (const { aggregateType, aggregateId } of streams.values()) {
        if ((aggregates.byName[aggregateType]?.snapshot ?? null) === null) continue;
        await transaction.snapshotStore.remove({ aggregateType, aggregateId });
      }
      return {
        ...NOTHING_SEALED,
        resealed: done.length,
        discarded: done.filter(({ discarded }) => discarded).length,
        left: left.size,
        discardedTypes,
        unread: unreadOfPerson,
        held,
      };
    });
    return addSealed(
      {
        ...sealed,
        resealed: sealed.resealed + bare.length - bareLeft.length,
        left: sealed.left + bareLeft.length,
        unread: [...unread, ...sealed.unread],
      },
      unsealable(nameless.length, nameless.map(qualified)),
    );
  };

  // A command's payload stored in an older shape than its marked command's, opened outside the
  // transaction that rewrites it, as the keys of its persons are read: `null` for any other, and
  // for every one while an instance on other marks runs, or newer code stored it.
  const rewritePlan = async (
    stored: StoredCommand,
    payload: unknown,
    keyOf: KeyOfFunction,
    rewrite: boolean,
  ): Promise<CommandRewritePlan | "other"> => {
    const of = aggregates.commandLineage.get(stored.type);
    const known = of?.command.schemaVersion ?? stored.schemaVersion;
    if (of === undefined || stored.schemaVersion === known) return "other";
    if (!rewrite || stored.schemaVersion > known || of.command.personal === null) return null;
    try {
      const opened = await openCommandPayload({
        payload,
        places: commandPlaces(stored),
        keys: outside,
        keyOf,
      });
      return planCommandRewrite({ of, stored, payload, opened });
    } catch (error) {
      if (!(error instanceof SealedElsewhereError)) throw error;
      return { left: "throws", error };
    }
  };

  const warnLeft = (fields: Readonly<Record<string, unknown>>, left: LeftCommand): void => {
    if (left.left === "throws") {
      logger.warn(
        "a scheduled command stored in an older shape stays as stored, as the error says; it fails when it runs",
        { ...fields, error: left.error },
      );
    } else {
      logger.warn(
        "a scheduled command stored in an older shape stays as stored, the values of several persons feeding a field of its current shape; it runs as stored",
        { ...fields, shared: left.fields },
      );
    }
  };

  const commands = async (
    entries: readonly ScheduledCommand[],
    started: number,
    rewrite: boolean,
    clear?: ClearPlaces,
  ): Promise<Sealed> => {
    const owned: Owned<{ entry: ScheduledCommand; plan: ResealPlan<Record<string, unknown>> }>[] =
      [];
    const rewrites: Owned<{ entry: ScheduledCommand; rewrite: CommandRewrite }>[] = [];
    const nameless: ScheduledCommand[] = [];
    const keyOf = sealedKeys(outside);
    let left = 0;
    for (const entry of entries) {
      const stored = scheduledCommandOf(entry);
      const rewritten =
        clear === undefined
          ? await rewritePlan(stored, entry.command.payload, keyOf, rewrite)
          : "other";
      if (rewritten === "unsealable") nameless.push(entry);
      else if (rewritten !== null && rewritten !== "other" && "left" in rewritten) {
        left += 1;
        warnLeft(
          { dedupeKey: entry.dedupeKey, command: stored.type, schemaVersion: stored.schemaVersion },
          rewritten,
        );
      } else if (rewritten !== null && rewritten !== "other") {
        rewrites.push({
          person: rewritten.person,
          item: { entry, rewrite: rewritten },
          others: rewritten.persons,
        });
      }
      if (rewritten !== "other") continue;
      const plan = planPayloadReseal({
        marks: aggregates.commandLineage.get(stored.type)?.command.personal ?? null,
        payload: entry.command.payload,
        aggregateId: entry.command.aggregateId,
        places: commandPlaces(stored),
        clearIn: clearInOf(
          clear,
          () => commandOwnerOf(stored),
          commandHeld(stored, entry.command.payload),
        ),
      });
      if (plan === "unsealable") nameless.push(entry);
      else if (plan !== null) owned.push({ person: plan.person, item: { entry, plan } });
    }
    const sealed = await perPerson(owned, async (items, transaction, keys) => {
      let discarded = 0;
      let resealed = 0;
      let held: HeldMoves | null = null;
      const unwritten = new Set<string>();
      for (const { entry, plan } of items) {
        const holding = createHoldingOpen({
          transaction,
          categories,
          open: leavingElsewhere(keys.open, warnElsewhere({ dedupeKey: entry.dedupeKey })),
          owner: () => commandOwnerOf(scheduledCommandOf(entry)),
        });
        const opened = await plan.opened(holding.open);
        if (holding.held()) {
          held = addHeld(held, { position: STORES_ONLY, at: await heldAt(transaction) });
        }
        if (opened === null) continue;
        const chosen = await chosenFor(
          opened.sealing,
          sealedBeforeIn(
            transaction,
            () => commandOwnerOf(scheduledCommandOf(entry)),
            commandAt(scheduledCommandOf(entry)),
          ),
          (category, before, was) =>
            keys.payload(plan.person, category, entry.scheduledAt ?? null, before, was),
        );
        if (chosen.discarded) discarded += 1;
        const payload = await opened.seal(keyOfChosen(chosen));
        await transaction.scheduler.reseal({
          dedupeKey: entry.dedupeKey,
          from: entry.command.payload,
          payload,
          persons: personsAfter(entry.persons, plan.person, payload, opened.sealing),
        });
        if (chosen.discarded && !(await holdsCommand(transaction, entry.dedupeKey, payload))) {
          unwritten.add(endedCommandId(entry.dedupeKey));
        }
        resealed += 1;
      }
      await keys.noteMoves(unwritten);
      return { ...NOTHING_SEALED, resealed, discarded, held };
    });
    const rewrote = await perPerson(rewrites, async (items, transaction, keys) => {
      let discarded = 0;
      let resealed = 0;
      let held: HeldMoves | null = null;
      const unwritten = new Set<string>();
      for (const { entry, rewrite: plan } of items) {
        if (
          await holdsRewrite(transaction, scheduledCommandOf(entry), entry.command.payload, plan)
        ) {
          const at = await heldAt(transaction);
          held = addHeld(held, { position: STORES_ONLY, at, whole: STORES_ONLY });
          continue;
        }
        resealed += 1;
        const before = sealedBeforeIn(
          transaction,
          () => commandOwnerOf(scheduledCommandOf(entry)),
          commandAt(scheduledCommandOf(entry)),
          started,
        );
        const written = await rewriteCommand(
          plan,
          async (value) =>
            keys.payload(
              value.person,
              value.category,
              entry.scheduledAt ?? null,
              await before(value),
            ),
          keys.open,
        );
        if (written.discarded) discarded += 1;
        await transaction.scheduler.reseal({
          dedupeKey: entry.dedupeKey,
          from: entry.command.payload,
          payload: written.payload,
          persons: personsRewritten(entry.persons, plan, written),
          schemaVersion: { from: entry.schemaVersion, to: plan.schemaVersion },
        });
        if (
          written.discarded &&
          !(await holdsCommand(transaction, entry.dedupeKey, written.payload))
        ) {
          unwritten.add(endedCommandId(entry.dedupeKey));
        }
      }
      await keys.noteMoves(unwritten);
      return { ...NOTHING_SEALED, resealed, discarded, held };
    });
    return addSealed(
      addSealed(sealed, { ...rewrote, left: rewrote.left + left }),
      unsealable(
        nameless.length,
        nameless.map((entry) => entry.command.type),
      ),
    );
  };

  // Whom a policy or process letter's work names now: the person of the event it ran on, as the
  // marks of now name them.
  const personOfWork = async (
    letter: StoredDeadLetter,
    marked: AggregatesRuntime,
  ): Promise<string | null> => {
    const event = await storage.eventStore.readOne({
      aggregateType: letter.aggregateType,
      aggregateId: letter.aggregateId,
      eventId: letter.eventId,
    });
    return event === null ? null : personOfEvent({ aggregates: marked, event });
  };

  // Whom the state of a process letter's instance names, as the marks of now name them, as it
  // stood when the step failed: the instance the letter recorded, or else the one the event routes
  // to, or the deadline's own. Read as a handler reads it, in its current shape, where the marks
  // name its fields; one its upcast cannot read names whom it was stored naming.
  const instanceStatePerson = async (letter: StoredDeadLetter): Promise<string | null> => {
    const process = processes.byName[letter.handler];
    if (process === undefined || process.personal === null) return null;
    const aggregateType = processAggregateType(process.name);
    // Never routed again when recorded: a type retired or no longer handled since routes nowhere,
    // and a `correlate` changed since may route to another instance.
    let instanceId: string | null = letter.instanceId ?? letter.aggregateId;
    // A deadline's letter names the instance's stream, by any name of its lineage.
    if (
      letter.instanceId === undefined &&
      processes.byName[processOfStream(letter.aggregateType) ?? ""] !== process
    ) {
      const event = await reading.readOne(
        keepingUnread({
          aggregateType: letter.aggregateType,
          aggregateId: letter.aggregateId,
          eventId: letter.eventId,
        }),
      );
      try {
        // An event its upcasts throw on fails this letter's naming alone, as a `correlate` that
        // throws does; one newer code wrote rejects the read, and waits for that code.
        if (event !== null) readOrThrow(event);
        instanceId = event === null ? null : process.instanceOf(event);
      } catch (error) {
        logger.warn(
          "the instance of a process letter could not be found; its state's person is not named",
          {
            letterId: letter.id,
            process: process.name,
            error,
          },
        );
        instanceId = null;
      }
    }
    if (instanceId === null) return null;
    const { events } = await reading.load(
      keepingUnread({ aggregateType, aggregateId: instanceId }),
    );
    const failed = events.findIndex(
      (event) =>
        event.type === PROCESS_EVENTS.failed &&
        isRecord(event.payload) &&
        event.payload.letterId === letter.id,
    );
    const before = failed === -1 ? events : events.slice(0, failed);
    const carrier = before.findLast((event) => lifecycleStateOf(event.payload) !== null);
    if (carrier !== undefined && unreadOf(carrier) !== undefined) {
      return unreadStatePerson(process, instanceId, carrier.person);
    }
    const { state } = foldProcess({
      initialState: process.initialState,
      deadlineFields: process.deadlineFields,
      renamedDeadlines: process.renamedDeadlines,
      events: before,
    });
    const named = statePersonOf({
      marks: process.personal,
      state: state as Readonly<Record<string, unknown>>,
      instanceId,
    });
    if (named !== null || process.personal.person !== null) return named;
    // A value forgotten since reads `null`, but the state that held it sealed named the instance.
    return carrier !== undefined && Object.keys(envelopesIn(carrier)).length > 0
      ? instanceId
      : null;
  };

  // A policy or process letter that failed since these marks ran named nobody under them, and its
  // text stays as the failure left it; one of a process filed before letters named the person of
  // the instance's state is sealed under their keys too. Only a scheduled letter holds a payload.
  const planLetter = async (
    letter: StoredDeadLetter,
    started: number,
    marked: AggregatesRuntime,
    keyOf: KeyOfFunction,
    rewrite: boolean,
    clear?: ClearPlaces,
  ): Promise<LetterPlan | "unsealable" | LeftCommand | null> => {
    const stored = letterCommandOf(letter);
    const rewritten =
      letter.kind === "scheduled" && clear === undefined
        ? await rewritePlan(stored, letter.payload, keyOf, rewrite)
        : "other";
    if (rewritten === null || rewritten === "unsealable") return rewritten;
    if (rewritten !== "other" && "left" in rewritten) return rewritten;
    const payload =
      rewritten === "other"
        ? planPayloadReseal({
            marks:
              letter.kind === "scheduled"
                ? (aggregates.commandLineage.get(stored.type)?.command.personal ?? null)
                : null,
            payload: letter.payload,
            aggregateId: letter.aggregateId,
            places: commandPlaces(stored),
            clearIn: clearInOf(
              clear,
              () => commandOwnerOf(stored),
              commandHeld(stored, letter.payload),
            ),
          })
        : null;
    if (payload === "unsealable") return "unsealable";
    const ofRewrite = rewritten === "other" ? null : rewritten;
    // A letter that names nobody keeps its text in the clear.
    let text: string | null = null;
    let ofState: string | null = null;
    const earlier = Date.parse(letter.lastFailedAt) < started;
    if (letter.kind === "process" && earlier && letter.statePerson === undefined) {
      ofState = await instanceStatePerson(letter);
    }
    const ofPayload = payload?.person ?? ofRewrite?.person ?? null;
    if (letter.person === null && letter.kind === "scheduled") text = ofPayload;
    else if (letter.person === null && earlier) {
      text = (await personOfWork(letter, marked)) ?? ofState;
    }
    const statePerson = ofState === (letter.person ?? text) ? null : ofState;
    const person = ofPayload ?? text ?? (statePerson === null ? null : letter.person);
    if (person === null) return null;
    return { letter, person, payload, rewrite: ofRewrite, text: text !== null, statePerson };
  };

  // Resolves to whether a value was sealed under a key no store keeps, `null` when it wrote nothing:
  // the letter is gone, or neither its payload nor its text is as the plan read them.
  const resealLetter = async (
    { letter, person: named, payload, rewrite, text, statePerson }: LetterPlan,
    started: number,
    transaction: StorageTransaction,
    keys: ResealKeys,
    onHeld: (held: HeldMoves) => void,
  ): Promise<boolean | null | "as it was"> => {
    // The plan read the letter before this transaction: what was written since, a text a redaction
    // sealed for good, is kept as it is now, never written over with what was read.
    const now = await transaction.deadLetterStore.get(letter.id);
    if (now === null) return null;
    const payloadAsRead = payloadHeld(now) === payloadHeld(letter);
    const textAsRead = textHeld(now) === textHeld(letter);
    if (!payloadAsRead && !textAsRead) return null;
    let { person, errorMessage, errorStack, payload: stored, persons } = now;
    let discarded = false;
    let changed = false;
    let held = false;
    const { place: message } = letterPlaces(now)("errorMessage");
    const { place: stack } = letterPlaces(now)("errorStack");
    const before = sealedBeforeIn(
      transaction,
      () => commandOwnerOf(letterCommandOf(letter)),
      commandAt(letterCommandOf(letter)),
      started,
    );
    const rewriting =
      payloadAsRead &&
      rewrite !== null &&
      !(await holdsRewrite(transaction, letterCommandOf(letter), letter.payload, rewrite));
    const whole = payloadAsRead && rewrite !== null && !rewriting;
    if (whole) held = true;
    if (rewriting) {
      changed = true;
      const written = await rewriteCommand(
        rewrite,
        async (value) =>
          keys.payload(
            value.person,
            value.category,
            letterCommandOf(letter).timestamp,
            await before(value),
          ),
        keys.open,
      );
      discarded ||= written.discarded;
      stored = written.payload;
      persons = personsRewritten(persons, rewrite, written);
    }
    if (payloadAsRead && payload !== null) {
      const holding = createHoldingOpen({
        transaction,
        categories,
        open: leavingElsewhere(keys.open, warnElsewhere({ deadLetter: letter.id })),
        owner: () => commandOwnerOf(letterCommandOf(letter)),
      });
      const opened = await payload.opened(holding.open);
      held ||= holding.held();
      if (opened !== null) {
        changed = true;
        const chosen = await chosenFor(opened.sealing, before, (category, sealed, was) =>
          keys.payload(payload.person, category, letterCommandOf(letter).timestamp, sealed, was),
        );
        discarded ||= chosen.discarded;
        const sealed = await opened.seal(keyOfChosen(chosen));
        stored = sealed;
        persons = personsAfter(persons, payload.person, sealed, opened.sealing);
      }
    }
    if (held) {
      const at = await heldAt(transaction);
      onHeld({ position: STORES_ONLY, at, ...(whole ? { whole: STORES_ONLY } : {}) });
    }
    if (textAsRead && text) {
      changed = true;
      const { keys: under, discarded: thrownAway } = await keys.errorText(
        named,
        letter.lastFailedAt,
      );
      discarded ||= thrownAway;
      person = named;
      // Around what the work's other readers sealed it under already, if anyone.
      errorMessage = await sealUnderAll(under, named, errorMessage, message);
      if (errorStack !== undefined) {
        errorStack = await sealUnderAll(under, named, errorStack, stack);
      }
    }
    const sealedForState = textAsRead ? statePerson : null;
    // A move that waits leaves it so, and so does a value no key opens any more.
    if (!changed && sealedForState === null) return "as it was";
    if (sealedForState !== null) {
      const { keys: under, discarded: thrownAway } = await keys.errorText(
        sealedForState,
        letter.lastFailedAt,
      );
      discarded ||= thrownAway;
      errorMessage = await sealUnderAll(under, sealedForState, errorMessage, message);
      if (errorStack !== undefined) {
        errorStack = await sealUnderAll(under, sealedForState, errorStack, stack);
      }
    }
    const ofState = sealedForState ?? now.statePerson;
    await transaction.deadLetterStore.reseal(letter.id, {
      person,
      ...(ofState === undefined ? {} : { statePerson: ofState }),
      ...(now.readPersons === undefined ? {} : { readPersons: now.readPersons }),
      errorMessage,
      ...(errorStack === undefined ? {} : { errorStack }),
      ...(stored === undefined ? {} : { payload: stored }),
      ...(persons === undefined ? {} : { persons }),
      ...(rewriting ? { schemaVersion: rewrite.schemaVersion } : {}),
    });
    return discarded;
  };

  // A retired type's event a letter's work ran on is sealed before the letters are gone through,
  // so the person its envelope names, not the sets, names whom the letter's text is sealed for.
  const letters = async (
    batch: readonly StoredDeadLetter[],
    started: number,
    marks: StoredMarks,
    rewrite: boolean,
    clear?: ClearPlaces,
  ): Promise<Sealed> => {
    const marked = { ...aggregates, storedMarks: marks };
    const owned: Owned<LetterPlan>[] = [];
    const nameless: StoredDeadLetter[] = [];
    const keyOf = sealedKeys(outside);
    let left = 0;
    const plans = await Promise.all(
      batch.map((letter) => planLetter(letter, started, marked, keyOf, rewrite, clear)),
    );
    plans.forEach((plan, index) => {
      const letter = batch[index] as StoredDeadLetter;
      if (plan === "unsealable") nameless.push(letter);
      else if (plan !== null && "left" in plan) {
        left += 1;
        warnLeft(
          {
            letterId: letter.id,
            command: letter.eventType,
            schemaVersion: letter.schemaVersion ?? 1,
          },
          plan,
        );
      } else if (plan !== null) {
        owned.push({
          person: plan.person,
          item: plan,
          others: [
            ...(plan.statePerson === null ? [] : [plan.statePerson]),
            ...(plan.rewrite?.persons ?? []),
          ],
        });
      }
    });
    const sealed = await perPerson(owned, async (items, transaction, keys) => {
      let discarded = 0;
      let unwritten = 0;
      let kept = 0;
      let held: HeldMoves | null = null;
      for (const plan of items) {
        const written = await resealLetter(plan, started, transaction, keys, (more) => {
          held = addHeld(held, more);
        });
        if (written === null) unwritten += 1;
        else if (written === "as it was") kept += 1;
        else if (written) discarded += 1;
      }
      return {
        ...NOTHING_SEALED,
        resealed: items.length - unwritten - kept,
        discarded,
        left: unwritten,
        held,
      };
    });
    return addSealed(
      { ...sealed, left: sealed.left + left },
      unsealable(
        nameless.length,
        nameless.map((letter) => letter.handler),
      ),
    );
  };

  const answers = async (records: readonly IdempotencyRecord[], now: Date): Promise<Sealed> => {
    let erased = 0;
    for (const [known, until] of current) if (until <= now.getTime()) current.delete(known);
    for (const record of records) {
      const { key, answer, expiresAt } = record;
      const known = `${key}\n${expiresAt}`;
      if (answer === null || current.has(known)) continue;
      if (isEarlierAnswer(answer)) {
        if (atRest === null) continue;
        await storage.idempotencyStore.erase({ key, filed: await atRest.lookup(key), now });
        erased += 1;
        continue;
      }
      // One sealed elsewhere is no answer, as one under a key that is gone.
      const opened = await unlessElsewhere(openAnswer({ keys: outside, atRest, record }));
      if (opened !== null && (opened.marks ?? null) === marks) {
        current.set(known, Date.parse(expiresAt));
        continue;
      }
      await storage.idempotencyStore.erase({ key, now });
      erased += 1;
    }
    return { ...NOTHING_SEALED, resealed: erased };
  };

  return { events, commands, letters, answers };
};
