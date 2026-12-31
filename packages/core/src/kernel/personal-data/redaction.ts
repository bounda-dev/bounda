import type { Storage, StorageTransaction } from "../../adapter/adapter.ts";
import type { AcceptedDeclarationStore } from "../../adapter/storage/accepted-declaration-store.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore, ResealedEvent } from "../../adapter/storage/event-store.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type KeyedPerson,
  type PersonalKeyStore,
  type ScanArgs,
  type SealedValue,
} from "../../adapter/storage/personal-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  SchemaAheadError,
  type SchemaAheadErrorArgs,
  ValidationError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import {
  BOUNDA_AGGREGATE,
  type CancelledCommand,
  PERSONAL_DATA_REDACTED_EVENT,
  type PersonalDataRedactedPayload,
  type RedactedEvent,
  type RemovedDeadLetter,
} from "../../modules/bounda-events.ts";
import { storedTypeOf } from "../aggregate/as-stored.ts";
import { storedStreamName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime, ShapeRuntime } from "../aggregate/runtime.ts";
import { holderOf, shapeRuntimeOf, withHolder } from "../aggregate/stored-types.ts";
import { scheduledCommandId } from "../command/pipeline.ts";
import {
  letterCommandOf,
  type StoredCommand,
  scheduledCommandOf,
} from "../command/stored-commands.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { recordSealedClear } from "../read-model/settled-scrubs.ts";
import { addressed } from "../recipients/addressing.ts";
import type { CurrentAddressFunction } from "../recipients/build.ts";
import { causedBy } from "../shared/causation.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import {
  leavesIn,
  matches,
  type Needle,
  needlesOf,
  sameValueText,
} from "../shared/value-search.ts";
import { appendSystemEvent } from "../system-events.ts";
import type { PersonalCategories, StoredCategoryName } from "./categories.ts";
import { commandAsHeld } from "./command-shapes.ts";
import {
  heldCommandFields,
  type KeyOfFunction,
  openCommandPayload,
  sealedKeys,
} from "./commands.ts";
import { categoryOf, createDisposableKey, isSealed, type PersonalKey, seal } from "./crypto.ts";
import type { EndedTold } from "./ended-told.ts";
import {
  type ErrorText,
  type ErrorTextField,
  failureText,
  type HeldText,
  letterText,
  type OpenTextFunction,
  openedText,
  openTextWith,
} from "./errors.ts";
import { eventOwner } from "./field-categories.ts";
import { withFreshMarks } from "./fresh-marks.ts";
import {
  recordAt,
  rewriteWaitsFor,
  sealedBeforeIn,
  type WaitingMove,
  waitsBehindIn,
} from "./held-moves.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "./marks.ts";
import {
  changedBy,
  fedBy,
  type OlderShape,
  olderShapeOf,
  shapeHolding,
  sourcesOf,
} from "./older-shapes.ts";
import { commandPlaces, eventPlaces, textPersons } from "./places.ts";
import type { RetentionDueFunction } from "./reconciliation.ts";
import { appliedParts, blockedRowOf } from "./redaction-parts.ts";
import { redactionReach, targetUnderCurrentName, unsealedFor } from "./redaction-targets.ts";
import { dropWaitsRows, heldBackEvents, holdsBack, waitsRowOf } from "./redaction-waits.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import { chosenFor, keyOfChosen, openedOrUnread } from "./reseal-batches.ts";
import {
  createResealKeys,
  needsUpcastRewrite,
  type OpenSealedFunction,
  openSealedWith,
  personYetNamed,
  planUpcastRewrite,
  type ResealKeys,
  type UpcastPlan,
} from "./resealing.ts";
import { retains } from "./retention.ts";
import { type CopySource, openCopy, sealCopy } from "./sealed-copy.ts";
import { type FieldPlaces, unlessElsewhere } from "./sealed-place.ts";
import { eventMarksOf } from "./stored-marks.ts";
import type { PersonalKeys } from "./wrapped-keys.ts";

// The scheduler command type of the runtime's entry that keeps what a redaction made unreadable,
// sealed again for the entry, until every read model has written `null` over its copies and
// every one that projects an event type it reached was rebuilt from after it: the worker drives
// those rebuilds and completes the entry then. It names no person, so a `forget` leaves it to that
// end, its values unreadable once their key is gone.
export const REDACTION_SCRUB_COMMAND: "bounda.RedactionScrub" = "bounda.RedactionScrub";

export interface RedactionScrubKeyFunction {
  (eventId: string): string;
}

export const redactionScrubKey: RedactionScrubKeyFunction = (eventId) => `redaction:${eventId}`;

export interface ScrubPlacesFunction {
  (entry: { readonly dedupeKey: string; readonly personId: string }): FieldPlaces;
}

// Of the old values that entry keeps, sealed for the person it is about though it names no one.
export const scrubPlaces: ScrubPlacesFunction = ({ dedupeKey, personId }) =>
  commandPlaces({
    dedupeKey,
    type: REDACTION_SCRUB_COMMAND,
    aggregateId: personId,
    persons: [{ person: personId }],
  });

// The payload of that entry: the old values, each under the person's key the event held it under,
// the position of the `PersonalDataRedacted` every read model has to pass first, and the event
// types it reached, `<aggregate>.<event>`, which tell the read models to rebuild.
export interface RedactionScrubPayload {
  readonly personId: string;
  readonly position: number;
  readonly values: readonly SealedValue[];
  readonly types: readonly string[];
}

export interface ScrubWaitsArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  // As the scrub names them.
  readonly types: RedactionScrubPayload["types"];
  // Whether the store's catalogue held events of the aggregate and type when this code started.
  readonly heldAtStart: (aggregateType: string, type: string) => boolean;
  // Whether an instance on other marks runs, as the backfill's walk tells it.
  readonly othersRunning: () => Promise<boolean>;
}

export interface ScrubWaitsFunction {
  (args: ScrubWaitsArgs): Promise<boolean>;
}

// The aggregate and type of a qualified type this code does not read, `null` for one it does: of an
// aggregate it has, under any name of its lineage, retired or not, or a process's lifecycle event,
// which no read model projects.
const unreadKind = (
  aggregates: Pick<AggregatesRuntime, "byName">,
  qualified: string,
): { readonly aggregateType: string; readonly type: string } | null => {
  const dot = qualified.lastIndexOf(".");
  const aggregateType = qualified.slice(0, dot);
  const type = qualified.slice(dot + 1);
  const reads =
    processOfStream(aggregateType) !== null ||
    aggregates.byName[aggregateType]?.lineage.has(type) === true;
  return reads ? null : { aggregateType, type };
};

// Whether a redaction's scrub waits for other code to settle it: it reached a type this code has
// no module for, which newer code wrote, and only code that reads it rebuilds what its read models
// derive from it, as a reconciliation that meets such a type waits for that code. A type the store
// held when this code started, of an aggregate it dropped, waits only while code of other marks
// runs, which may be the newer code that wrote it.
export const scrubWaits: ScrubWaitsFunction = async ({
  aggregates,
  types,
  heldAtStart,
  othersRunning,
}) => {
  const unread = types.flatMap((qualified) => unreadKind(aggregates, qualified) ?? []);
  if (unread.length === 0) return false;
  return (
    unread.some(({ aggregateType, type }) => !heldAtStart(aggregateType, type)) ||
    (await othersRunning())
  );
};

// A value a redaction made unreadable, as it read before.
export interface RedactedValue {
  readonly category: string;
  readonly value: unknown;
  // The key the event held it sealed under, `null` for a value it held in the clear.
  readonly key: PersonalKey | null;
  // The other categories it was copied from, where there is any.
  readonly sources?: readonly CopySource[];
}

export interface RedactWithinArgs {
  readonly transaction: StorageTransaction;
  // The transaction's keys, unwrapped.
  readonly keys: PersonalKeys;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
  readonly identity: { readonly id: string; readonly timestamp: string };
  readonly context: CausationContext;
  // The key a port goes by now, of any it had: the recipients told are addressed by it.
  readonly addressOf: CurrentAddressFunction;
  // Whether an event the store does not hold, of another type or about another person, and a
  // field it cannot reach, are refused with `ValidationError`, as a client asking for them is;
  // skipped otherwise, as a redaction applied again to a copy that predates the event is.
  readonly strict: boolean;
  // Whether a forget ledger keeps the intention, whose reconciliation applies it again: then a
  // strict refusal commits its row in place of the redaction, and one that waits holds the backfill
  // off its events. Without, nothing would apply it again or let the backfill go on: a refusal rolls
  // back, and one that waits rejects, for its caller to try again.
  readonly kept: boolean;
  readonly rewrites: RewritesFunction;
  // Whether the backfill has gone through every scheduled command and dead letter: until then, one
  // applied again looks at those that name nobody too, which means reading them all.
  readonly storesWalked?: RewritesFunction | undefined;
  // The ids of the events it leaves in the shape they are stored in, though it may write them in
  // their current one: another redaction names them so, and is still to apply.
  readonly heldBack?: ReadonlySet<string> | undefined;
  // The ids of the redactions of its transaction, whose waits hold back nothing of each other.
  readonly among?: ReadonlySet<string> | undefined;
  // By the id of each event another of them may write in its current shape first, the fields of that
  // shape this one seals. It commits as having sealed those another sealed too.
  readonly beside?: ReadonlyMap<string, readonly ReachedField[]> | undefined;
  // By the id of each such event, the fields of that shape any of them seals: the first to write it
  // so leaves there, for the others, those no schema declares.
  readonly keeping?: ReadonlyMap<string, readonly string[]> | undefined;
  // By which a move of a value waits; none does without, as in a store no app runs on.
  readonly categories?: PersonalCategories | undefined;
  // By which a value past its days where it was ends with them rather than moving; none does without.
  readonly due?: RetentionDueFunction | undefined;
  // What the ledger tells of what the moves this database took in from it ended.
  readonly told?: EndedTold | undefined;
}

// Fields of an event sealed beside those a target names, which this code cannot tell apart from
// them: of the current shape, given by the fields named and by others too, or, of a type it has no
// module for, every field the marks tie to the person.
export interface WidenedEvent {
  readonly eventId: string;
  readonly fields: readonly string[];
}

export interface Redacted {
  readonly event: StoredEvent;
  readonly payload: PersonalDataRedactedPayload;
  readonly values: readonly RedactedValue[];
  // The key the values went in under, which no store keeps.
  readonly disposable: PersonalKey;
  // Why the first target it left can never apply with this code, `null` where it left none: the
  // redaction applied every other target, and keeps the ones it left, as `blockedRowOf` tells.
  readonly blocked: ValidationError | null;
  readonly widened: readonly WidenedEvent[];
}

// What a redaction that waits rejects with where no forget ledger keeps it to apply later.
const unkept = (id: string): ValidationError =>
  new ValidationError(
    `The redaction ${id} waits to apply to an event stored in an older shape, while an instance of the previous code runs, and no forget ledger keeps it to apply once that instance stops: it applies nothing now, so ask for it again once the deploy has finished`,
    [{ path: [], message: "Expected no instance of the previous code running" }],
  );

// The redaction the identity names is in the store already, committed by a reconciliation
// meanwhile.
export interface HeldRedaction {
  readonly held: StoredEvent;
}

// A strict redaction its transaction refused, which committed its refusal row and nothing else.
export interface RefusedRedaction {
  readonly refused: ValidationError;
}

// A redaction that is not strict and committed nothing. Either a target waits: a field it asks of
// an event stored in an older shape comes from stored fields it cannot seal alone in that shape, as
// one that gives another field too or that the upcasts cannot read as `null`, while code before it
// runs, which may read only that shape; or a target is newer code's. Applied in part, it would
// count as applied and leave that field readable: it applies once that code stops, writing the
// event in its current shape. Or every target that holds anything of the person is one this code
// can never apply, which the entry keeps.
export interface WaitingRedaction {
  readonly waiting: true;
  // Why this code can never apply the first such target; `null` where one waits, whatever the
  // others are.
  readonly blocked: ValidationError | null;
  // Why it is newer code's to apply: a target names its fields in a schema version past the one
  // this code reads its type in. It waits for that code whatever else it meets.
  readonly ahead: SchemaAheadError | null;
}

// `null` when nothing asked for held a value a key of the person still opened, or the intention
// was refused before.
export type RedactOutcome = Redacted | HeldRedaction | RefusedRedaction | WaitingRedaction | null;

export interface RedactWithinFunction {
  (args: RedactWithinArgs): Promise<RedactOutcome>;
}

interface Resealed {
  readonly event: StoredEvent;
  // As the store writes it again: with the schema version of its current shape, for an event
  // written in it first.
  readonly written: ResealedEvent;
  readonly fields: readonly string[];
  readonly current: CurrentNaming | null;
  readonly widened: readonly string[];
  // The categories of `fields` where another redaction of the transaction sealed them.
  readonly sealedBeside: readonly string[];
  // The keys of the values it held in the clear that writing it in its current shape sealed.
  readonly clear: readonly string[];
}

export type CurrentNaming = NonNullable<RedactedEvent["current"]>;

// Whether an event stored in an older shape may be written in its current one now, as the
// backfill's walk tells it from the checkpoints: while an instance on other marks runs, as in a
// rolling deploy, it may not read that shape, and the event stays in the one it has.
export interface RewritesFunction {
  (checkpoints: Pick<CheckpointStore, "list">): Promise<boolean>;
}

// How a redaction writes an event stored in an older shape in its current one first, sealed as
// the walk writes it.
export interface Rewriting {
  allowed(event: Pick<StoredEvent, "id">): Promise<boolean>;
  // The move of a value the event holds that waits, which the walk leaves the event as stored for.
  waitsFor(
    event: StoredEvent,
    holder: Readonly<Record<string, unknown>>,
    marks: PersonalMarks | null,
    plan: UpcastPlan,
    // `null` where no key is at hand, and any value may be any field's.
    open: OpenSealedFunction | null,
  ): Promise<WaitingMove | null>;
  // With each of `redacting` sealed there, though the current schema may not declare it.
  payload(plan: UpcastPlan, event: StoredEvent, redacting: readonly string[]): Promise<unknown>;
}

// As the walk tells it, of what the stores have accepted by the first event asked of: once a check,
// or once a transaction.
export const waitingIn =
  (
    stores: Pick<StorageTransaction, "acceptedDeclaration" | "personalKeys">,
    categories: PersonalCategories | undefined,
    declared: Parameters<typeof eventOwner>[0],
  ): Rewriting["waitsFor"] =>
  async (event, holder, marks, plan, open) => {
    const fields = marks?.fields ?? [];
    const waits = await rewriteWaitsFor(
      stores,
      categories ?? null,
      holder,
      fields.map((field) => fieldCategory(marks as PersonalMarks, field)),
    );
    if (waits !== null) return waits;
    const held = { owner: eventOwner(declared, event), written: event.timestamp, holder };
    const any = await waitsBehindIn(stores, {
      ...held,
      sealing: fields.map((field) => ({ field })),
    });
    if (any === null || open === null) return any;
    const opened = await openedOrUnread(plan, open);
    return opened === null || "unread" in opened
      ? any
      : waitsBehindIn(stores, { ...held, sealing: opened.sealing });
  };

interface Holding {
  readonly event: StoredEvent;
  readonly holder: Readonly<Record<string, unknown>>;
}

// The event the target names and what holds its fields, its payload or, for a process's lifecycle
// event, the state it carries; or why it cannot be redacted for the person. One that is not strict
// takes an event that names nobody yet, stored before its type marked anything, as in a copy
// restored from then, for whom the walk would name. Where this code cannot tell, since it marks
// nothing there or its upcasts throw, it is the person's, as it was when they were redacted.
const holdingOf = (
  event: StoredEvent | null,
  target: RedactedEvent,
  personId: string,
  yetNamed: (event: StoredEvent) => string | null,
): Holding | string => {
  if (event === null) return "the store holds no such event";
  if (event.type !== target.type) return `it is a ${event.type}, not a ${target.type}`;
  if ((event.person ?? yetNamed(event)) !== personId) {
    return `it does not name the person ${personId}`;
  }
  const holder = holderOf(event);
  return holder === null ? "it holds no fields" : { event, holder };
};

const holdsValue = (value: unknown): boolean => value !== undefined && value !== null;

const refusal = (target: RedactedEvent, why: string): ValidationError =>
  new ValidationError(`redact cannot reach the event ${target.id}: ${why}`, [
    { path: ["events"], message: why },
  ]);

// A field a redaction seals for a field the target names.
export interface ReachedField {
  // As the holder names it.
  readonly field: string;
  // As the target names it, which a refusal names.
  readonly asked: string;
  // The category a value held in the clear is sealed under; `null` where nothing marks it, which
  // leaves such a value alone.
  readonly category: string | null;
}

const markedCategory = (marks: PersonalMarks | null, field: string): string | null =>
  marks?.fields.includes(field) === true ? fieldCategory(marks, field) : null;

const asNamed = (
  marks: PersonalMarks | null,
  fields: readonly string[],
  unmarked: string | null = null,
): ReachedField[] =>
  fields.map((field) => ({
    field,
    asked: field,
    category: markedCategory(marks, field) ?? unmarked,
  }));

// The category of a value in the clear that nothing marks, `null` where it is left alone. An event
// that names nobody yet holds it from before the marks the redaction was asked under, which this
// code may not have all of: left alone, it would count as redacted, and be the person's again once
// the code that marks it runs.
const unmarkedCategory = ({ person }: StoredEvent): string | null =>
  person === null ? DEFAULT_PERSONAL_CATEGORY : null;

// Throws the refusal for the first field the event holds neither sealed for the person nor in the
// clear where something marks it.
const checkFields = (
  holder: Readonly<Record<string, unknown>>,
  fields: readonly ReachedField[],
  target: RedactedEvent,
  personId: string,
): void => {
  for (const { field, asked, category } of fields) {
    const unsealed = unsealedFor(holder, field, personId, asked);
    const marked = holder[field] !== undefined && !isSealed(holder[field]) && category !== null;
    if (unsealed !== null && !marked) throw refusal(target, unsealed);
  }
};

export interface ReachedTarget {
  readonly event: StoredEvent;
  // The payload, or, for a process's lifecycle event, the state it carries: for an event written
  // in its current shape first, that shape.
  readonly holder: Readonly<Record<string, unknown>>;
  readonly fields: readonly ReachedField[];
  // The schema version of the current shape an event stored in an older one is written in.
  readonly rewritten: number | null;
  // How the current shape names what an event left in an older one has sealed, `null` where
  // `fields` names it so already, or where this code cannot tell.
  readonly current: CurrentNaming | null;
  // Those of `fields` sealed beside the ones the target names, as `WidenedEvent` tells.
  readonly widened: ReadonlySet<string>;
}

export interface ReachTargetArgs {
  readonly eventStore: Pick<EventStore, "readOne">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly personId: string;
  readonly target: RedactedEvent;
  readonly strict: boolean;
  // What an event stored in an older shape holds sealed is opened by it for its upcasts to read;
  // without, they read the envelopes as they are.
  readonly open: OpenSealedFunction | null;
  readonly rewriting: Rewriting | null;
  // What the error for a target only newer code reads tells beside its event: the id of the
  // redaction applied, where one is.
  readonly told: Pick<SchemaAheadErrorArgs, "redaction">;
}

// A target that applies nothing now, as `WaitingRedaction` tells, and what of its event a
// redaction could still make unreadable, whichever fields it names.
export interface Unapplied {
  // Why this code can never apply it, `null` for one that waits.
  readonly blocked: ValidationError | null;
  readonly ahead: SchemaAheadError | null;
  readonly held: ReachedTarget;
}

const reachedAs = (
  event: StoredEvent,
  holder: Readonly<Record<string, unknown>>,
  fields: readonly ReachedField[],
): ReachedTarget => ({
  event,
  holder,
  fields,
  rewritten: null,
  current: null,
  widened: new Set(),
});

// The values of the event a redaction could make unreadable, whichever fields it names: each one
// sealed, which `sealableFields` takes where it is the person's under a key they hold, and each one
// in the clear that `takes` lets it seal.
const heldValues = (
  event: StoredEvent,
  holder: Readonly<Record<string, unknown>>,
  takes: (field: string) => boolean,
): ReachedTarget =>
  reachedAs(
    event,
    holder,
    Object.keys(holder)
      .filter((field) => holdsValue(holder[field]) && (isSealed(holder[field]) || takes(field)))
      .map((field) => ({ field, asked: field, category: DEFAULT_PERSONAL_CATEGORY })),
  );

// Whether the marks of now, or a set the store recorded for the event's type, mark the field.
const markedNowOrThen =
  (aggregates: AggregatesRuntime, event: StoredEvent, marks: PersonalMarks | null) =>
  (field: string): boolean =>
    markedCategory(marks, field) !== null ||
    aggregates.storedMarks
      .of(event.aggregateType, event.type)
      .some((set) => set?.fields.includes(field) === true);

interface FedFields {
  readonly fields: readonly string[];
  // Those of them a field the target does not name, of the shape that holds one it names, gives too.
  readonly shared: readonly string[];
}

// The fields of the current shape that those a target names in an earlier one give, `null` where
// that cannot be told.
const fedFrom = (
  older: OlderShape,
  read: Readonly<Record<string, unknown>>,
  shapes: readonly unknown[],
  upTo: number,
  fields: readonly string[],
): FedFields | null => {
  const fed = (at: number, field: string) => fedBy({ shape: older, payload: read, at, field });
  const onto = new Set<string>();
  const shared = new Set<string>();
  for (const field of fields) {
    const at = shapeHolding(shapes.slice(0, upTo + 1), field);
    // Left, as `reachOlder` leaves a field the event does not hold.
    if (at === null) continue;
    const given = fed(at, field);
    const holding = shapes[at];
    if (given === null || !isRecord(holding)) return null;
    // `null` for one whose fields cannot be told, which may give any.
    const others = Object.keys(holding)
      .filter((other) => !fields.includes(other))
      .map((other) => fed(at, other));
    for (const name of given) {
      onto.add(name);
      if (others.some((gives) => gives?.includes(name) !== false)) shared.add(name);
    }
  }
  return { fields: [...onto], shared: [...shared] };
};

// Those fields where they give some, and none of them is given by a field of that shape the target
// does not name too, which sealing it would take with it; `null` otherwise.
const mappedOnto = (
  older: OlderShape,
  read: Readonly<Record<string, unknown>>,
  shapes: readonly unknown[],
  upTo: number,
  fields: readonly string[],
): readonly string[] | null => {
  const fed = fedFrom(older, read, shapes, upTo, fields);
  return fed === null || fed.shared.length > 0 || fed.fields.length === 0 ? null : fed.fields;
};

const openedIn = async (
  holder: Readonly<Record<string, unknown>>,
  places: FieldPlaces,
  open: OpenSealedFunction,
): Promise<Record<string, unknown>> => {
  const opened: Record<string, unknown> = { ...holder };
  for (const [field, value] of Object.entries(holder)) {
    if (isSealed(value)) opened[field] = (await open(value, places(field)))?.value ?? null;
  }
  return opened;
};

interface OlderReach {
  readonly args: ReachTargetArgs;
  readonly event: StoredEvent;
  readonly marks: PersonalMarks | null;
  readonly holder: Readonly<Record<string, unknown>>;
  readonly older: OlderShape;
  // The index, among the shapes from the stored one, of the one the target names its fields in.
  readonly upTo: number;
  // The schema version of the type's current shape.
  readonly schemaVersion: number;
}

type Rewrite = (
  fields: readonly ReachedField[],
  widened: ReadonlySet<string>,
) => Promise<ReachedTarget>;

// Writes the event in its current shape, as the walk writes it, with `fields` of that shape sealed.
// Run only where the upcasts made that shape a record, of the payload opened as the plan opens it,
// which sealing keeps one.
const rewriteWith =
  (
    { target, strict, personId }: Pick<ReachTargetArgs, "target" | "strict" | "personId">,
    event: StoredEvent,
    plan: UpcastPlan,
    rewriting: Rewriting,
  ): Rewrite =>
  async (fields, widened) => {
    const payload = await rewriting.payload(
      plan,
      event,
      fields.map(({ field }) => field),
    );
    const holder = holderOf({ aggregateType: event.aggregateType, payload }) as Readonly<
      Record<string, unknown>
    >;
    if (strict) checkFields(holder, fields, target, personId);
    return {
      event,
      holder,
      fields,
      rewritten: plan.schemaVersion,
      current: null,
      widened,
    };
  };

// An event stored in an older shape, whose fields a target names as an export gives them, in the
// current shape, or as one of its earlier shapes, a ledger's entry from then, held them: each in
// the latest shape that holds it up to the one its schema version names. Named all in the current
// shape, or, named in an earlier one, given each by fields of the current shape that give nothing
// else, it is written in it first, as the walk writes it, unless the walk would wait; otherwise
// each field is reached by the stored fields its value comes from, and the current shape's names
// for them are kept beside, where this code can tell them.
const reachOlder = async ({
  args,
  event,
  marks,
  holder,
  older,
  upTo,
  schemaVersion,
}: OlderReach): Promise<ReachedTarget | Unapplied | null> => {
  const { personId, target, strict, open, rewriting, aggregates } = args;
  const opening: OpenSealedFunction | null =
    strict || open === null ? open : (sealed, at) => unlessElsewhere(open(sealed, at));
  const read =
    opening === null ? holder : await openedIn(holder, eventPlaces(aggregates, event), opening);
  const shapes = older.shapesOf(read);
  const values = Object.keys(holder).filter((field) => holdsValue(holder[field]));
  const sealed = new Set(values.filter((field) => isSealed(holder[field])));
  // Read without its keys, where the upcasts cannot read the envelopes: any value it holds may be
  // one a field asked for comes from.
  const anyValue = reachedAs(
    event,
    holder,
    values.map((field) => ({ field, asked: field, category: DEFAULT_PERSONAL_CATEGORY })),
  );
  if (shapes === null) {
    if (strict) throw refusal(target, "its upcasts cannot read what it holds");
    if (open === null) return anyValue;
    // Read as forgotten, what it held of the person may be what the upcasts throw on: nothing to
    // redact is left there.
    const gone = sealed.size > 0 && [...sealed].every((field) => !holdsValue(read[field]));
    if (event.person !== null && gone) return null;
    const why = "its upcasts cannot read what it holds";
    return { blocked: runtimeText(refusal(target, why)), ahead: null, held: anyValue };
  }
  const current = shapes.at(-1);
  const last = shapes.length - 1;
  const unmarked = unmarkedCategory(event);
  // With every field asked in the current shape, those; named in an earlier shape, a name the
  // current one holds may be another field's since.
  const naming =
    upTo < last
      ? mappedOnto(older, read, shapes, upTo, target.fields)
      : isRecord(current) && target.fields.every((field) => current[field] !== undefined)
        ? target.fields
        : null;
  // Not while code before it runs, which may read only the stored shape, nor while a value it holds
  // waits for its move: a field the stored shape cannot give up alone waits for that.
  const plan =
    rewriting === null ? null : planUpcastRewrite({ event, aggregates, person: personId });
  const moving =
    rewriting === null || plan === null
      ? null
      : await rewriting.waitsFor(event, holder, marks, plan, opening);
  const rewrite =
    rewriting !== null && plan !== null && moving === null && (await rewriting.allowed(event))
      ? rewriteWith(args, event, plan, rewriting)
      : null;
  // Why a client's redaction is refused, with the ways out where accepting a move is one.
  const refused = (why: string, beside?: string): ValidationError =>
    refusal(
      target,
      moving === null
        ? why
        : `${why}, and the event stays in the shape it is stored in while what it holds in "${moving.from}" waits for its move to "${moving.into}" to be accepted: accept it${beside === undefined ? "" : `, or redact "${beside}" too`}`,
    );
  if (rewrite !== null && naming !== null)
    return rewrite(asNamed(marks, naming, unmarked), new Set());
  const marked = new Set(values.filter(markedNowOrThen(aggregates, event, marks)));
  // A field of the current shape is personal whatever stored field its value comes from; a stored
  // field the current shape holds unmarked under its own name is not, whatever it feeds, nor one
  // that only selects where the value goes.
  const categoryOf = (field: string, derived: string | null, selectors: readonly string[]) =>
    markedCategory(marks, field) ??
    ((isRecord(current) && current[field] !== undefined) || selectors.includes(field)
      ? null
      : derived);
  // Nor is such a field, held in the clear, taken for what it feeds: written in the current shape,
  // it stays readable there.
  const candidates = values.filter(
    (field) =>
      sealed.has(field) ||
      marked.has(field) ||
      !(isRecord(current) && current[field] !== undefined),
  );
  // A wait ends once no code before it runs, and this redaction writes the event in its current
  // shape. A target `naming` cannot map seals there every field its fields give, those other fields
  // give too included: an erasure fails closed. This code can never apply one of a type it never
  // writes so, nor one whose fields it cannot tell that of.
  const waits = async (why: string): Promise<ReachedTarget | Unapplied> => {
    const held = heldValues(event, holder, (field) => candidates.includes(field));
    // With `rewrite`, `naming` is `null` here: the two together returned above.
    if (rewrite !== null) {
      const fed = fedFrom(older, read, shapes, upTo, target.fields);
      if (fed !== null) {
        const fields = fed.fields.map((field) => ({
          field,
          asked: field,
          category: markedCategory(marks, field) ?? DEFAULT_PERSONAL_CATEGORY,
        }));
        return rewrite(fields, new Set(fed.shared));
      }
      const untold = `${why}, and which fields of its current shape that gives cannot be told`;
      return { blocked: runtimeText(refusal(target, untold)), ahead: null, held };
    }
    const never = !needsUpcastRewrite({ event, aggregates });
    return { blocked: never ? runtimeText(refusal(target, why)) : null, ahead: null, held };
  };
  // Of the fields of the current shape a stored field gives, that of the first one marked: a field
  // renamed since is marked under its new name alone.
  const givenCategory = (field: string, at: number): string | null =>
    (fedFrom(older, read, shapes, at, [field])?.fields ?? [])
      .map((given) => markedCategory(marks, given))
      .find((category) => category !== null) ?? null;
  const unreadable = (asked: string): string =>
    `its upcasts cannot read "${asked}" once what it comes from is gone`;
  // The fields a field asked of the shape at `at` is reached by, or why it cannot be. Named as the
  // stored shape holds it, it is reached by itself, unless, sealed for good, it would read as
  // `null`, which the upcasts cannot read.
  const reaching = (asked: string, at: number): readonly ReachedField[] | string => {
    if (at === 0) {
      return older.shapesOf(read, new Set([asked])) === null
        ? unreadable(asked)
        : [
            {
              field: asked,
              asked,
              category: categoryOf(asked, givenCategory(asked, 0), []) ?? unmarked,
            },
          ];
    }
    // Named in a shape between the stored one and the current, as an event that names nobody yet
    // holds it in the clear, by what it gives in the current one.
    const derived =
      at === last
        ? markedCategory(marks, asked)
        : event.person === null
          ? givenCategory(asked, at)
          : null;
    const sources = sourcesOf({
      shape: older,
      payload: read,
      candidates,
      sealed,
      marked,
      at,
      field: asked,
    });
    if (sources.unread) return unreadable(asked);
    if (sources.unsure) {
      return `it cannot tell which of the fields "${asked}" comes from holds its value`;
    }
    if (sources.fields.length === 0 && strict) {
      if (derived === null) throw refusal(target, `it holds "${asked}" in the clear`);
      // Marked now, but made of nothing a redaction can seal: resolving would leave it readable.
      if (sources.held) {
        throw refusal(target, `its upcasts make "${asked}" of nothing it holds for the person`);
      }
    }
    const holding = shapes[at];
    const untold = event.person === null && derived === null;
    if (untold && isRecord(holding) && holdsValue(holding[asked])) {
      return `nothing marks "${asked}" in this code`;
    }
    return sources.fields.map((field) => ({
      field,
      asked,
      category: categoryOf(field, derived, sources.selectors),
    }));
  };
  const reached = new Map<string, ReachedField>();
  for (const asked of target.fields) {
    const at = shapeHolding(shapes.slice(0, upTo + 1), asked);
    if (at === null) {
      if (strict) throw refusal(target, `it holds no "${asked}"`);
      continue;
    }
    const fields = reaching(asked, at);
    if (typeof fields === "string") {
      if (strict) throw refused(fields);
      if (open === null) return anyValue;
      return waits(fields);
    }
    if (strict) checkFields(holder, fields, target, personId);
    // Sealed for good, they would take with them what else the shape makes of them: a client asks
    // for that too, or waits for code that writes the event in its current shape.
    const other = changedBy({
      shape: older,
      payload: read,
      at,
      nulled: new Set(fields.map(({ field }) => field)),
    }).find((field) => !target.fields.includes(field));
    if (other !== undefined) {
      const why = `redacting "${asked}" would also change "${other}"`;
      if (strict) throw refused(why, other);
      return waits(why);
    }
    for (const found of fields) if (!reached.has(found.field)) reached.set(found.field, found);
  }
  // Read without its keys, the upcasts read an envelope as it is, not as what it holds, as
  // `contact?.address` reads one as a contact without an address: any may be what a field comes
  // from.
  if (open === null) {
    for (const field of sealed) {
      reached.set(field, { field, asked: field, category: DEFAULT_PERSONAL_CATEGORY });
    }
  }
  return {
    ...reachedAs(event, holder, [...reached.values()]),
    current: naming === null ? null : { schemaVersion, fields: naming },
  };
};

// What this code runs of the event's type, or of the state its process's lifecycle event carries;
// `null` for one it has no module for, as a retired type.
const moduleOf = (aggregates: AggregatesRuntime, event: StoredEvent): ShapeRuntime | null =>
  shapeRuntimeOf({ aggregates, event });

export interface CurrentNamingOfArgs {
  readonly aggregates: AggregatesRuntime;
  readonly event: StoredEvent;
  // The stored payload as the upcasts read it, opened.
  readonly payload: Readonly<Record<string, unknown>>;
  // As the stored shape names them.
  readonly fields: readonly string[];
}

export interface CurrentNamingOfFunction {
  (args: CurrentNamingOfArgs): CurrentNaming | null;
}

// The fields of the current shape that stored fields of an event in an older one give, as
// `mappedOnto` tells them, with that shape's schema version; `null` where it tells none.
export const currentNamingOf: CurrentNamingOfFunction = ({
  aggregates,
  event,
  payload,
  fields,
}) => {
  const older = olderShapeOf({ event, aggregates });
  if (older === null) return null;
  const shapes = older.shapesOf(payload);
  if (shapes === null) return null;
  const mapped = mappedOnto(older, payload, shapes, 0, fields);
  // One upcast to each schema version past the stored one.
  const schemaVersion = event.metadata.schemaVersion + shapes.length - 1;
  return mapped === null ? null : { schemaVersion, fields: mapped };
};

// The target as it names its fields once its event is stored at or past the schema version of the
// current naming it keeps beside them.
const namedFor = (target: RedactedEvent, stored: number): RedactedEvent => {
  const { current, ...named } = target;
  return current !== undefined && stored >= current.schemaVersion
    ? { ...named, fields: current.fields, schemaVersion: current.schemaVersion }
    : named;
};

// Of a type this code has no module for, a target named in another schema version than its event
// is stored in may name another field by a name the event holds: never sealed by name, it seals
// every field the marks tie to the person. This code can never apply it where they tie none: what
// it keeps it for is what a set of marks ties to the person, or, where none marks a field the event
// holds, any value it holds, in the clear too, since nothing tells which is theirs.
const reachedByMarks = (
  target: RedactedEvent,
  { event, holder }: Holding,
  marks: PersonalMarks | null,
  aggregates: AggregatesRuntime,
): ReachedTarget | Unapplied => {
  const fields = marks?.fields.filter((field) => holdsValue(holder[field])) ?? [];
  if (fields.length === 0) {
    const marked = markedNowOrThen(aggregates, event, marks);
    const held = heldValues(event, holder, Object.keys(holder).some(marked) ? marked : () => true);
    const why = `it names its fields as schema version ${String(target.schemaVersion)} held them, is stored in version ${event.metadata.schemaVersion}, which this code has no module for, and no marks tell which of its fields hold the person's data`;
    return { blocked: runtimeText(refusal(target, why)), ahead: null, held };
  }
  return {
    ...reachedAs(event, holder, asNamed(marks, fields)),
    widened: new Set(fields.filter((field) => !target.fields.includes(field))),
  };
};

// The target's event with the fields a redaction seals for it, `null` for one a redaction leaves:
// one the store does not hold, of another type or person, or that holds nothing. `strict` refuses
// those, and a field `checkFields` refuses. Its fields are read in the shape its schema version
// names: one past what this code reads is newer code's, as an event that code wrote is, and one
// older than the event's stored shape names fields no upcaster reads back, which this code can never
// apply.
export const reachTarget = async (
  args: ReachTargetArgs,
): Promise<ReachedTarget | Unapplied | null> => {
  const { eventStore, aggregates, processes, personId, strict } = args;
  const holding = holdingOf(
    await eventStore.readOne({
      aggregateType: args.target.aggregateType,
      aggregateId: args.target.aggregateId,
      eventId: args.target.id,
    }),
    targetUnderCurrentName({ aggregates, processes }, args.target),
    personId,
    (event) => (strict ? null : (personYetNamed({ event, aggregates, processes }) ?? personId)),
  );
  if (typeof holding === "string") {
    if (strict) throw refusal(args.target, holding);
    return null;
  }
  const { event, holder } = holding;
  const stored = event.metadata.schemaVersion;
  const target = namedFor(args.target, stored);
  // A retired type, which no schema marks, is marked by the sets the store recorded for it.
  const marks =
    redactionReach({ aggregates, processes, aggregateType: event.aggregateType, type: event.type })
      ?.marks ?? eventMarksOf({ aggregates, event });
  // Named by other code, its fields may be any of the event's that hold the person's data.
  const marked = markedNowOrThen(aggregates, event, marks);
  const held = () => heldValues(event, holder, event.person === null ? () => true : marked);
  const reachedByName = (): ReachedTarget => {
    const fields = asNamed(marks, target.fields, unmarkedCategory(event));
    if (strict) checkFields(holder, fields, target, personId);
    return reachedAs(event, holder, fields);
  };
  const upcast = moduleOf(aggregates, event);
  // Without a module, the runtime's own events and the lifecycle events of a process this code has
  // no state of are read as stored; so is an aggregate's type, but for a target named in another
  // schema version than its event is stored in.
  if (upcast === null) {
    const otherVersion = target.schemaVersion !== undefined && target.schemaVersion !== stored;
    return !event.metadata.system && otherVersion
      ? reachedByMarks(target, holding, marks, aggregates)
      : reachedByName();
  }
  // A target that records no schema version names its fields in the current shape.
  const version = target.schemaVersion ?? upcast.schemaVersion;
  if (version > upcast.schemaVersion) {
    const ahead = new SchemaAheadError({
      eventId: event.id,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      type: storedTypeOf(event),
      position: event.position,
      schemaVersion: version,
      known: upcast.schemaVersion,
      ...args.told,
    });
    return { blocked: null, ahead, held: held() };
  }
  // Written by newer code, as in a rolling deploy, the event is that code's to read.
  if (stored > upcast.schemaVersion) {
    const ahead = new SchemaAheadError({
      eventId: event.id,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      type: storedTypeOf(event),
      position: event.position,
      schemaVersion: stored,
      known: upcast.schemaVersion,
    });
    if (strict) throw ahead;
    return { blocked: null, ahead, held: held() };
  }
  // Never strict: a client names its fields in the version this code reads, which is past no
  // version stored here.
  if (version < stored) {
    const why = `it names its fields as schema version ${version} held them, and is stored in version ${stored} since, which no upcaster reads back`;
    return { blocked: runtimeText(refusal(target, why)), ahead: null, held: held() };
  }
  const older = olderShapeOf({ event, aggregates });
  if (older === null) return reachedByName();
  return reachOlder({
    args: { ...args, target },
    event,
    marks,
    holder,
    older,
    upTo: version - stored,
    schemaVersion: upcast.schemaVersion,
  });
};

export const once = <Value>(read: () => Promise<Value>): (() => Promise<Value>) => {
  let value: Promise<Value> | undefined;
  return () => {
    value ??= read();
    return value;
  };
};

export interface CheckReachableArgs {
  // The store as written, which holds the envelopes and the marks recorded.
  readonly eventStore: Pick<EventStore, "readOne" | "marksOf" | "types" | "lineageNames">;
  readonly checkpoints: Pick<CheckpointStore, "list">;
  readonly acceptedDeclaration: AcceptedDeclarationStore;
  readonly personalKeys: PersonalKeyStore;
  // The person's keys as the kernel reads them, unwrapped: an event stored in an older shape is
  // read through its upcasts as its export gives it.
  readonly keys: Pick<PersonalKeys, "opened">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly rewrites: RewritesFunction;
  readonly categories?: PersonalCategories | undefined;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
}

export interface CheckReachableFunction {
  (args: CheckReachableArgs): Promise<void>;
}

// Throws `ValidationError` for the first target `redactWithin` would refuse, before anything is
// recorded: a redaction refused here never reaches the ledger, whose reconciliation would apply it.
// Each field is reached sealed for the person, or held in the clear where the type marks it now
// or, for a retired type, where a set the store recorded marks it; of an event stored in an older
// shape, as `redactWithin` reaches it. A store whose marks no longer settle a retired type refuses
// it as the start does. `redactWithin`, strict, checks it all again by what its transaction reads,
// so marks that changed in between refuse it there, once its intention is in the ledger:
// `redactIntended` withdraws it there before the refusal is told.
export const checkReachable: CheckReachableFunction = async ({
  eventStore,
  checkpoints,
  acceptedDeclaration,
  personalKeys,
  keys,
  aggregates: started,
  processes,
  rewrites,
  categories,
  personId,
  targets,
}) => {
  const aggregates = await withFreshMarks({ eventStore, aggregates: started });
  const open = openSealedWith(keys);
  // Sealed under a key no store keeps: what is checked is only whom each field is sealed for.
  const rewriting: Rewriting = {
    allowed: once(() => rewrites(checkpoints)),
    waitsFor: waitingIn({ acceptedDeclaration, personalKeys }, categories, {
      aggregates,
      processes,
    }),
    payload: async (plan, _, redacting) => {
      const opened = await plan.opened(open, undefined, redacting);
      const key = await createDisposableKey();
      return opened.seal(() => key);
    },
  };
  for (const target of targets) {
    await reachTarget({
      eventStore,
      aggregates,
      processes,
      personId,
      target,
      strict: true,
      open,
      rewriting,
      told: {},
    });
  }
};

type SealableField<K> =
  | {
      readonly field: string;
      readonly clear: unknown;
      readonly category: string;
      readonly sealed: null;
    }
  | { readonly field: string; readonly sealed: SealedValue; readonly key: K };

// The fields reached that hold a value a redaction makes unreadable: one sealed for the person
// under a key `keyOf` finds, or one something marks held in the clear. A field the type no longer
// marks, or a retired type's no recorded set marks, is reached by its envelope alone, as a ledger's
// entry recorded while it was marked asks after a restore; one in the clear is left alone.
const sealableFields = async <K>(
  { fields, holder }: ReachedTarget,
  personId: string,
  keyOf: (fingerprint: string) => Promise<K | null>,
): Promise<readonly SealableField<K>[]> => {
  const found: SealableField<K>[] = [];
  for (const { field, category } of fields) {
    const stored = holder[field];
    if (!holdsValue(stored)) continue;
    if (!isSealed(stored)) {
      if (category !== null) found.push({ field, clear: stored, category, sealed: null });
      continue;
    }
    if (stored.$personal.person !== personId) continue;
    const key = await keyOf(stored.$personal.key);
    if (key !== null) found.push({ field, sealed: stored, key });
  }
  return found;
};

export interface RedactionSealsArgs {
  readonly eventStore: Pick<EventStore, "readOne" | "marksOf" | "types" | "lineageNames">;
  // The store as written: a key it finds is one the person's keys open.
  readonly keys: Pick<PersonalKeyStore, "find">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
  // The intention's id, whose parts applied already are not counted again.
  readonly redaction: string;
}

export interface RedactionSealsFunction {
  (args: RedactionSealsArgs): Promise<boolean>;
}

// Whether `redactWithin` applying the redaction again would make a field unreadable, now or once it
// no longer waits, without opening a key: what decides whether a redaction's intention still
// applies. Of an event stored in an older shape, the upcasts read its envelopes as they are, and
// any envelope a key the person holds opens counts; where they cannot read them, any value held in
// the clear too. Of a target that waits, that newer code is to apply, or that this code can never
// apply, any of its event's values `heldValues` finds that is still the person's to seal counts, as
// code that can apply it would find it: one sealed for them under a key they hold, and one in the
// clear that marks tie to them. A target a part of the redaction applied already counts nothing.
export const redactionSeals: RedactionSealsFunction = async ({
  keys,
  personId,
  targets,
  redaction,
  ...rest
}) => {
  const aggregates = await withFreshMarks(rest);
  const { covered } = await appliedParts({
    eventStore: rest.eventStore,
    personId,
    intentionId: redaction,
    targets,
  });
  for (const target of targets) {
    if (covered.has(target.id)) continue;
    const found = await reachTarget({
      ...rest,
      aggregates,
      personId,
      target,
      strict: false,
      open: null,
      rewriting: null,
      told: {},
    });
    if (found === null) continue;
    const fields = await sealableFields(
      "held" in found ? found.held : found,
      personId,
      (fingerprint) => keys.find(personId, fingerprint),
    );
    if (fields.length > 0) return true;
  }
  return false;
};

// What a field held, `null` for a copy one of whose sources is gone. A redaction that is not strict makes one sealed elsewhere unreadable too,
// `null` here, since nothing tells what it held: the record put back would hold the old value again.
const redactedValue = async (
  found: SealableField<PersonalKey>,
  places: FieldPlaces,
  strict: boolean,
  keyOf: PersonalKeys["opened"],
): Promise<RedactedValue | null> => {
  if (found.sealed === null) return { category: found.category, value: found.clear, key: null };
  const { field, key, sealed } = found;
  const opening = openCopy({
    sealed,
    at: places(field),
    keyOf: async (person, fingerprint) =>
      fingerprint === sealed.$personal.key ? key : keyOf(person, fingerprint),
  }).then((opened) => opened && { category: categoryOf(sealed), ...opened });
  return strict ? opening : unlessElsewhere(opening);
};

// Seals under `disposable`, in place of the holder, every field `sealableFields` finds; what they
// held goes to `values`.
const redactFields = async (
  args: RedactWithinArgs,
  reached: ReachedTarget,
  disposable: PersonalKey,
  values: RedactedValue[],
): Promise<{ readonly holder: Record<string, unknown>; fields: readonly string[] }> => {
  const { personId, keys } = args;
  const places = eventPlaces(args.aggregates, reached.event);
  const resealed: Record<string, unknown> = { ...reached.holder };
  const fields: string[] = [];
  const sealable = await sealableFields(reached, personId, (fingerprint) =>
    keys.opened(personId, fingerprint),
  );
  for (const found of sealable) {
    const redacted = await redactedValue(found, places, args.strict, keys.opened);
    resealed[found.field] = await seal({
      key: disposable,
      place: places(found.field).place,
      person: personId,
      category: found.sealed === null ? found.category : categoryOf(found.sealed),
      value: redacted?.value ?? null,
      redacted: true,
    });
    if (redacted !== null) values.push(redacted);
    fields.push(found.field);
  }
  return { holder: resealed, fields };
};

// The keys of the fields, but for those redacted, sealed that were not under their name: of a value
// held in the clear, or renamed since, which asks a read model at most for a rebuild it does not need.
const sealedClearIn = (
  event: StoredEvent,
  { holder, fields }: Awaited<ReturnType<typeof redactFields>>,
): readonly string[] => {
  const stored = holderOf(event) ?? {};
  return Object.entries(holder).flatMap(([field, value]) =>
    isSealed(value) && !fields.includes(field) && !isSealed(stored[field])
      ? [value.$personal.key]
      : [],
  );
};

const resealEvent = async (
  args: RedactWithinArgs,
  target: RedactedEvent,
  reading: Pick<ReachTargetArgs, "open" | "rewriting">,
  disposable: PersonalKey,
  values: RedactedValue[],
): Promise<Resealed | Unapplied | null> => {
  const reach = (rewriting: Rewriting | null) =>
    reachTarget({
      eventStore: args.transaction.eventStore,
      aggregates: args.aggregates,
      processes: args.processes,
      personId: args.personId,
      target,
      strict: args.strict,
      told: { redaction: args.identity.id },
      ...reading,
      rewriting,
    });
  const beside = args.beside?.get(target.id);
  let reached: Awaited<ReturnType<typeof reach>>;
  try {
    reached = await reach(reading.rewriting);
  } catch (error) {
    // A client is not refused for a redaction that waits: what the stored shape cannot give up
    // alone goes as if none did.
    if (!(args.strict && error instanceof ValidationError) || reading.rewriting === null) {
      throw error;
    }
    const { rewrites, transaction } = args;
    const allowed = once(() => rewrites(transaction.checkpointStore));
    reached = await reach({ ...reading.rewriting, allowed });
  }
  if (reached === null) return null;
  if ("held" in reached) {
    // One this code can never apply that holds nothing of the person's any more, as once their
    // fields were redacted by hand, leaves nothing to keep it for.
    const { personId, keys } = args;
    const left =
      reached.blocked === null ||
      (await sealableFields(reached.held, personId, (key) => keys.opened(personId, key))).length >
        0;
    return left ? reached : null;
  }
  const { event, rewritten, current, widened } = reached;
  // By name alone, one the current shape leaves unmarked would be left in the clear.
  const fields =
    beside !== undefined &&
    rewritten === null &&
    event.metadata.schemaVersion === target.current?.schemaVersion
      ? beside
      : reached.fields;
  const done = await redactFields(args, { ...reached, fields }, disposable, values);
  const sealedBeside: string[] = [];
  if (done.fields.length === 0) {
    const sealed = (beside ?? []).flatMap(({ field }) => {
      const value = reached.holder[field];
      return isSealed(value) ? [{ field, value }] : [];
    });
    if (sealed.length === 0) return null;
    sealedBeside.push(...sealed.map(({ value }) => categoryOf(value)));
    done.fields = sealed.map(({ field }) => field);
  }
  return {
    event,
    written: {
      position: event.position,
      payload: withHolder(event, done.holder),
      person: args.personId,
      ...(rewritten === null ? {} : { schemaVersion: rewritten }),
    },
    fields: done.fields,
    current,
    widened: [...widened].filter((field) => done.fields.includes(field)),
    sealedBeside,
    clear: rewritten === null ? [] : sealedClearIn(event, done),
  };
};

export interface RedactedMatcher {
  // Whether a value equals one redacted, as JSON keeps it.
  equal(value: unknown): boolean;
  // Whether a value equals one redacted or holds one somewhere in its text, as `expectRedacted`
  // finds a value: what was derived from an old value, as a greeting quoting it, goes with it.
  holds(value: unknown): boolean;
  // Whether a text holds one, the same way; `null`, a text no key opens, holds none.
  quotedIn(text: string | null): boolean;
}

export interface RedactedMatcherFunction {
  (personId: string, values: readonly RedactedValue[]): RedactedMatcher;
}

export const redactedMatcher: RedactedMatcherFunction = (personId, values) => {
  const texts = new Set(values.map(({ value }) => sameValueText(value)));
  const needles: readonly Needle[] = needlesOf({
    values: values.map(({ value }) => value),
    personId,
  });
  const found = (value: unknown): boolean =>
    leavesIn(value).some((leaf) => needles.some((needle) => matches(needle, leaf)));
  return {
    equal: (value) => texts.has(sameValueText(value)),
    holds: (value) => texts.has(sameValueText(value)) || found(value),
    quotedIn: found,
  };
};

const holdsRedacted = (
  payload: unknown,
  fields: readonly string[],
  matcher: RedactedMatcher,
): boolean => isRecord(payload) && fields.some((field) => matcher.holds(payload[field]));

export interface ScrubStoresArgs {
  readonly transaction: Pick<
    StorageTransaction,
    "scheduler" | "deadLetterStore" | "subscriberFailures" | "eventStore"
  >;
  readonly keys: PersonalKeys;
  readonly aggregates: AggregatesRuntime;
  readonly personId: string;
  readonly matcher: RedactedMatcher;
  readonly disposable: PersonalKey;
  // With `processes`, what names nobody in the stores is looked at too, as the walk may be yet to go
  // through them.
  readonly processes?: Pick<ProcessesRuntime, "byName"> | undefined;
}

export interface ScrubbedStores {
  readonly cancelledCommands: readonly CancelledCommand[];
  readonly removedDeadLetters: readonly RemovedDeadLetter[];
}

export interface ScrubStoresFunction {
  (args: ScrubStoresArgs): Promise<ScrubbedStores>;
}

// Whether the fields of a stored command's payload that hold the person's data, in the shape its
// command takes now, hold a redacted value. One sealed elsewhere counts as holding it: nothing
// tells, and the command would never run.
const payloadHolds = async (
  args: ScrubStoresArgs,
  keyOf: KeyOfFunction,
  stored: StoredCommand,
  payload: unknown,
): Promise<boolean> => {
  const held = await unlessElsewhere(heldOpened(args, keyOf, stored, payload));
  if (held === null) return true;
  const theirs = stored.persons.length > 0 || held.person === args.personId;
  return theirs && holdsRedacted(held.payload, held.fields, args.matcher);
};

// The fields of a stored command's payload that hold the person's data, opened, in the shape its
// command takes now, and whom its marks give them to.
const heldOpened = async (
  { keys, aggregates, personId }: ScrubStoresArgs,
  keyOf: KeyOfFunction,
  stored: StoredCommand,
  payload: unknown,
): Promise<{
  readonly payload: unknown;
  readonly fields: readonly string[];
  readonly person: string | null;
}> => {
  const opened = await openCommandPayload({
    payload,
    places: commandPlaces(stored),
    keys,
    keyOf,
  });
  const held = commandAsHeld({
    of: aggregates.commandLineage.get(stored.type),
    stored,
    ...opened,
    person: personId,
  });
  return {
    payload: held.payload,
    fields: heldCommandFields({ ...held, person: personId }),
    person: held.unshaped
      ? unshapedPerson(held.payload, stored.aggregateId, personId)
      : personOfPayload(held.marks, held.payload, stored.aggregateId),
  };
};

// Its field that names the person may have another name there: any that names them counts.
const unshapedPerson = (payload: unknown, aggregateId: string, personId: string): string | null =>
  [aggregateId, ...(isRecord(payload) ? Object.values(payload) : [])].some(
    (value) => personNamedBy(value) === personId,
  )
    ? personId
    : null;

const personOfPayload = (
  marks: PersonalMarks | null,
  payload: unknown,
  aggregateId: string,
): string | null => {
  if (marks === null || marks.person === null) return marks === null ? null : aggregateId;
  return isRecord(payload) ? personNamedBy(payload[marks.person]) : null;
};

// What the store lists as the person's and, while the walk may be yet to name whom the rest is
// about, what names nobody.
const theirsIn = async function* <Stored extends { readonly persons?: readonly KeyedPerson[] }>(
  { personId, processes }: ScrubStoresArgs,
  listed: (args: { readonly person: string }) => Promise<readonly Stored[]>,
  scan: (args: ScanArgs) => Promise<readonly Stored[]>,
  idOf: (stored: Stored) => string,
  isNameless: (stored: Stored) => boolean,
): AsyncGenerator<Stored> {
  yield* await listed({ person: personId });
  for (let after: string | undefined; processes !== undefined; ) {
    const page = await scan({ after, limit: SCAN_LIMIT });
    yield* page.filter(isNameless);
    const last = page.at(-1);
    if (last === undefined) break;
    after = idOf(last);
  }
};

const SCAN_LIMIT = 100;

const namesNobody = ({ persons = [] }: { readonly persons?: readonly KeyedPerson[] }): boolean =>
  persons.length === 0;

// The scheduled commands whose fields of the person hold a redacted value are cancelled: a command
// acting on a value its person said is wrong is what the redaction stops.
const cancelHolding = async (
  args: ScrubStoresArgs,
  keyOf: KeyOfFunction,
): Promise<readonly CancelledCommand[]> => {
  const { transaction } = args;
  const cancelled: CancelledCommand[] = [];
  const { scheduler } = transaction;
  const entries = theirsIn(
    args,
    scheduler.listByPerson,
    scheduler.scan,
    ({ dedupeKey }) => dedupeKey,
    namesNobody,
  );
  for await (const entry of entries) {
    const stored = scheduledCommandOf(entry);
    if (!(await payloadHolds(args, keyOf, stored, entry.command.payload))) continue;
    await transaction.scheduler.cancel(entry.dedupeKey);
    cancelled.push({
      commandId: scheduledCommandId(entry.dedupeKey) ?? entry.dedupeKey,
      type: entry.command.type,
    });
  }
  return cancelled;
};

// A letter's error text quoting a redacted value is sealed under a key no one keeps, as a
// forgetting leaves it; a scheduled command's letter whose payload holds one goes, as its command
// would.
const sealLetters = async (
  args: ScrubStoresArgs,
  keyOf: KeyOfFunction,
): Promise<readonly RemovedDeadLetter[]> => {
  const { transaction, personId, matcher, disposable } = args;
  const open = openTextWith(keyOf);
  const removed: RemovedDeadLetter[] = [];
  const { deadLetterStore } = transaction;
  const letters = theirsIn(
    args,
    deadLetterStore.listByPerson,
    deadLetterStore.scan,
    ({ id }) => id,
    isNamelessLetter,
  );
  for await (const letter of letters) {
    if (
      letter.kind === "scheduled" &&
      (await payloadHolds(args, keyOf, letterCommandOf(letter), letter.payload))
    ) {
      await transaction.deadLetterStore.remove(letter.id);
      removed.push({ id: letter.id, commandType: letter.handler });
      continue;
    }
    const text = await quotingText(letterText(letter), open, matcher, personId, disposable);
    if (text === null) continue;
    const nameless = isNamelessLetter(letter);
    if (nameless && isOfAnother(await personOfLetter(args, keyOf, letter), args)) continue;
    await transaction.deadLetterStore.reseal(letter.id, { ...letter, ...text });
  }
  return removed;
};

// Whether what a letter or a failure that names nobody yet tells of is another person's, whose text
// is theirs.
const isOfAnother = (person: string | null, { personId }: ScrubStoresArgs): boolean =>
  person !== null && person !== personId;

const personOfLetter = async (
  args: ScrubStoresArgs,
  keyOf: KeyOfFunction,
  letter: StoredDeadLetter,
): Promise<string | null> => {
  if (letter.kind === "scheduled") {
    const opening = heldOpened(args, keyOf, letterCommandOf(letter), letter.payload);
    return (await unlessElsewhere(opening))?.person ?? null;
  }
  const { aggregateType, aggregateId, eventId } = letter;
  return personOfNamed(
    args,
    await args.transaction.eventStore.readOne({ aggregateType, aggregateId, eventId }),
  );
};

const personOfNamed = (
  { aggregates, processes }: ScrubStoresArgs,
  event: StoredEvent | null | undefined,
): string | null => {
  if (event === null || event === undefined || processes === undefined) return null;
  return event.person ?? personYetNamed({ event, aggregates, processes });
};

const isNamelessLetter = (letter: StoredDeadLetter): boolean =>
  namesNobody(letter) &&
  letter.person === null &&
  letter.statePerson === undefined &&
  letter.readPersons === undefined;

// The failures kept in the clear that quote a value redacted: one stored before the person held any
// key leaves none for the scrub that settles the redaction to find it by.
const sealFailures = async (args: ScrubStoresArgs): Promise<void> => {
  const { transaction, keys, personId, matcher, disposable } = args;
  const { subscriberFailures, eventStore } = transaction;
  if (args.processes === undefined) return;
  const open = openTextWith(sealedKeys(keys));
  for (const failure of await subscriberFailures.list()) {
    if (failure.person !== null || failure.readPersons !== undefined) continue;
    const text = await quotingText(failureText(failure), open, matcher, personId, disposable);
    if (text === null) continue;
    const [event] = await eventStore.readAll({ afterPosition: failure.position - 1, limit: 1 });
    if (event?.id === failure.eventId && isOfAnother(personOfNamed(args, event), args)) continue;
    await subscriberFailures.reseal(failure.subscriber, { eventId: failure.eventId, ...text });
  }
};

// What the person's scheduled commands and dead letters hold of the values redacted: a command
// whose payload holds one is cancelled and a scheduled command's letter is removed, as a
// forgetting cancels and removes them, and a letter whose error text quotes one has its text
// sealed for good.
export const scrubStores: ScrubStoresFunction = async (args) => {
  const keyOf = sealedKeys(args.keys);
  await sealFailures(args);
  return {
    cancelledCommands: await cancelHolding(args, keyOf),
    removedDeadLetters: await sealLetters(args, keyOf),
  };
};

export interface ScrubKeyHoldersArgs {
  // The stores as written, read before the transaction that scrubs them.
  readonly storage: Pick<Storage, "scheduler" | "deadLetterStore">;
  readonly personId: string;
}

export interface ScrubKeyHoldersFunction {
  (args: ScrubKeyHoldersArgs): Promise<readonly string[]>;
}

const envelopePersons = (payload: unknown): readonly string[] =>
  isRecord(payload)
    ? Object.values(payload)
        .filter(isSealed)
        .map(({ $personal }) => $personal.person)
    : [];

// Everyone `scrubStores` opens a key of: the person, and whoever else the payloads of their
// scheduled commands and dead letters, and the error texts of those letters, are sealed under.
export const scrubKeyHolders: ScrubKeyHoldersFunction = async ({ storage, personId }) => {
  const commands = await storage.scheduler.listByPerson({ person: personId });
  const letters = await storage.deadLetterStore.listByPerson({ person: personId });
  return [
    ...new Set([
      personId,
      ...commands.flatMap(({ command }) => envelopePersons(command.payload)),
      ...letters.flatMap((letter) => [...textPersons(letter), ...envelopePersons(letter.payload)]),
    ]),
  ];
};

export interface QuotingTextFunction {
  (
    stored: HeldText,
    open: OpenTextFunction,
    matcher: RedactedMatcher,
    personId: string,
    disposable: PersonalKey,
  ): Promise<ErrorText | null>;
}

// An error's text sealed for good when its message or its stack, as opened, quotes a redacted
// value, or does not open there; `null` when neither does.
export const quotingText: QuotingTextFunction = async (
  stored,
  open,
  matcher,
  personId,
  disposable,
) => {
  // One sealed elsewhere counts as quoting it: nothing tells.
  const read = await unlessElsewhere(openedText(open, stored));
  const { errorMessage, errorStack } = read ?? { errorMessage: null, errorStack: null };
  if (read !== null && ![errorMessage, errorStack ?? null].some((text) => matcher.quotedIn(text))) {
    return null;
  }
  const sealed = (field: ErrorTextField, text: string | null) =>
    seal({
      key: disposable,
      place: stored.places(field).place,
      person: personId,
      category: DEFAULT_PERSONAL_CATEGORY,
      value: text,
      redacted: true,
    });
  return {
    errorMessage: await sealed("errorMessage", errorMessage),
    ...(stored.errorStack === undefined
      ? {}
      : { errorStack: await sealed("errorStack", errorStack ?? null) }),
  };
};

// What the read models open to write over: each old value sealed in the scrub's entry, under the key
// the event held it under, and one it held in the clear under the person's key in force of its
// category, which any copy of it in a read model is under. They may hold none, and none is created: on
// a copy restored from before the marks, the walk would seal under it what a forgetting still to be
// applied again ends.
const scrubbed = async (
  keys: PersonalKeys,
  { dedupeKey, personId }: { readonly dedupeKey: string; readonly personId: string },
  values: readonly RedactedValue[],
): Promise<readonly SealedValue[]> => {
  const sealed: SealedValue[] = [];
  const places = scrubPlaces({ dedupeKey, personId });
  for (const { category, value, key: held, sources } of values) {
    const key = held ?? (await keys.held(personId, category));
    if (key === null) continue;
    const { place } = places("values", sealed.length);
    sealed.push(await sealCopy({ key, place, person: personId, category, sources, value }));
  }
  return sealed;
};

export interface AllowedArgs
  extends Pick<RedactWithinArgs, "rewrites" | "heldBack" | "among" | "identity"> {
  readonly checkpoints: Pick<CheckpointStore, "list">;
}

export interface AllowedFunction {
  (args: AllowedArgs): Rewriting["allowed"];
}

// Any event may be written in its current shape while `rewrites` says so, but those held back, by
// the caller or by the row of a redaction that waits, as they hold the backfill off.
export const allowedIn: AllowedFunction = ({
  checkpoints,
  rewrites,
  heldBack,
  among,
  identity,
}) => {
  const allowed = once(() => rewrites(checkpoints));
  const waitedFor = once(async () =>
    heldBackEvents(await checkpoints.list(), among ?? new Set([identity.id])),
  );
  return async ({ id }) =>
    heldBack?.has(id) !== true && (await allowed()) && !(await waitedFor()).has(id);
};

// Written in its current shape as the walk writes it, in the transaction that redacts it, which a
// store runs one at a time with the walk's: each value under the key the walk would choose.
const rewritingIn = (
  transaction: StorageTransaction,
  keys: ResealKeys,
  {
    rewrites,
    heldBack,
    among,
    identity,
    categories,
    strict,
    keeping,
    ...declared
  }: Pick<
    RedactWithinArgs,
    | "strict"
    | "keeping"
    | "rewrites"
    | "heldBack"
    | "among"
    | "identity"
    | "categories"
    | "aggregates"
    | "processes"
  >,
): Rewriting => ({
  allowed: allowedIn({
    checkpoints: transaction.checkpointStore,
    rewrites,
    heldBack,
    among,
    identity,
  }),
  waitsFor: waitingIn(transaction, categories, declared),
  payload: async (plan, event, redacting) => {
    // One in the clear is the walk's to seal, by every forgetting of the ledger still to be applied
    // again: under a key in force by then, none of those would reach it.
    const opened = await plan.opened(keys.open, strict ? undefined : "left", [
      ...new Set([...redacting, ...(keeping?.get(event.id) ?? [])]),
    ]);
    const chosen = await chosenFor(
      opened.sealing,
      sealedBeforeIn(transaction, () => eventOwner(declared, event), recordAt(event)),
      (category, before) => keys.event(plan.person, category, event.position, before),
    );
    return opened.seal(keyOfChosen(chosen));
  },
});

// The redacted event as `PersonalDataRedacted` names it: under the names the store holds the event
// and its stream under, which code from before a rename knows too, and the schema version of the
// shape the fields sealed are named in, with the current shape's names beside them where those
// differ.
const redactedEventOf = (
  names: Pick<RedactWithinArgs, "aggregates" | "processes">,
  { current: _, ...target }: RedactedEvent,
  done: Resealed,
): RedactedEvent => ({
  ...target,
  aggregateType: storedStreamName(names, target.aggregateType),
  type: storedTypeOf(done.event),
  fields: done.fields,
  schemaVersion: done.written.schemaVersion ?? done.event.metadata.schemaVersion,
  ...(done.current === null ? {} : { current: done.current }),
});

interface Judged<Outcome> {
  readonly target: RedactedEvent;
  readonly done: Outcome;
}

// Seals for good, in place, the fields the targets name that hold a value the person's keys still
// open, each under a key made for the redaction and let go at once, and appends
// `PersonalDataRedacted` with the identity given. In the same transaction the snapshots of those
// streams go and the person's remembered answers are erased, the scheduled commands and dead
// letters whose payload holds an old value go, the letters whose text quotes one are sealed for
// good, and the old values wait, as the events held them, for the read models to write over their
// copies. One that is not strict judges each target on its own: where one waits, or is newer
// code's, it applies none, as `WaitingRedaction` tells, and holds the backfill off the events it
// names in an older version than the walk would write them in, or, where no forget ledger keeps
// it, rejects; where one is a target this code can never apply, it applies the others, and its
// `PersonalDataRedacted` is the first part of the redaction, which a later part, under the next id
// `appliedParts` gives, completes once code that can apply the rest runs. Applied again, a part
// covers its targets, and a field sealed for good holds nothing to seal.
export const redactWithin: RedactWithinFunction = async (args) => {
  const { transaction, ids, clock, personId, identity, context, addressOf } = args;
  const { checkpointStore } = transaction;
  const parts = await appliedParts({
    eventStore: transaction.eventStore,
    personId,
    intentionId: identity.id,
    targets: args.targets,
  });
  const blockedRow = blockedRowOf(identity.id);
  // Kept by a part that left a target this code can never apply, as `blockedRowOf` tells.
  const inPart = (await checkpointStore.get(blockedRow)) > 0;
  const intention = { eventId: identity.id, forgottenAt: identity.timestamp };
  const waitsNoMore = (): Promise<void> =>
    dropWaitsRows({ checkpoints: checkpointStore, intention, targets: args.targets });
  if (parts.held !== null && !inPart) {
    await waitsNoMore();
    return { held: parts.held };
  }
  // Refused when it was asked, it waits for nothing, though a reconciliation that met it first left
  // it waiting.
  if ((await checkpointStore.get(refusalRowOf(identity.id))) > 0) {
    await waitsNoMore();
    return null;
  }
  // A retired type's values are redacted as the marks the store holds say, read in the transaction
  // that writes, which runs one at a time with the one a walk records its sets sealed in.
  const fresh = {
    ...args,
    aggregates: await withFreshMarks({
      eventStore: transaction.eventStore,
      aggregates: args.aggregates,
    }),
  };
  const resealKeys = createResealKeys({
    transaction,
    keys: args.keys,
    ...(args.due === undefined ? {} : { due: args.due }),
    told: args.told,
  });
  const reading = {
    open: resealKeys.open,
    rewriting: rewritingIn(transaction, resealKeys, args),
  };
  const disposable = await createDisposableKey();
  const values: RedactedValue[] = [];
  const resealed: Judged<Resealed>[] = [];
  // Every target is reached before anything is written, so a refusal commits its row alone, and
  // the first that newer code applies is told over one that waits.
  const unapplied: Judged<Unapplied>[] = [];
  try {
    for (const target of args.targets) {
      if (parts.covered.has(target.id)) continue;
      const done = await resealEvent(fresh, target, reading, disposable, values);
      if (done === null) continue;
      if ("held" in done) unapplied.push({ target, done });
      else resealed.push({ target, done });
    }
  } catch (error) {
    if (!(args.strict && args.kept && error instanceof ValidationError)) throw error;
    await checkpointStore.set(refusalRowOf(identity.id), Date.parse(identity.timestamp));
    return { refused: error };
  }
  const ahead = unapplied.find(({ done }) => done.ahead !== null)?.done.ahead ?? null;
  const blocked = unapplied.find(({ done }) => done.blocked !== null)?.done.blocked ?? null;
  const waits = unapplied.some(({ done }) => done.ahead === null && done.blocked === null);
  if (ahead !== null || waits) {
    if (!args.kept) throw ahead ?? unkept(identity.id);
    const judged = [
      ...resealed.map(({ target, done }) => ({ target, event: done.event })),
      ...unapplied.map(({ target, done }) => ({ target, event: done.held.event })),
    ];
    for (const { target, event } of judged) {
      if (holdsBack({ aggregates: fresh.aggregates, target, event })) {
        await checkpointStore.set(waitsRowOf(intention, target.id), event.position);
      }
    }
    return { waiting: true, blocked: waits ? null : blocked, ahead };
  }
  await waitsNoMore();
  if (resealed.length === 0) {
    if (blocked !== null) return { waiting: true, blocked, ahead: null };
    if (parts.held === null) return null;
    await checkpointStore.remove(blockedRow);
    return { held: parts.held };
  }
  await transaction.eventStore.reseal(resealed.map(({ done }) => done.written));
  // Named only now, an event counts as its person's activity, as the walk that names one has it.
  if (args.categories !== undefined && retains(args.categories)) {
    for (const { event } of resealed.map(({ done }) => done)) {
      if (event.person !== null) continue;
      await transaction.persons.record({
        person: personId,
        position: event.position,
        lastActiveAt: event.timestamp,
        forgottenAt: null,
      });
    }
  }
  await resealKeys.noteMoves();
  const events = resealed.map(({ target, done }) => redactedEventOf(args, target, done));
  // A snapshot folded from the old value would hand it to the next command. A process keeps none.
  const streams = new Map(
    resealed.map(({ done: { event } }) => [
      JSON.stringify([event.aggregateType, event.aggregateId]),
      event,
    ]),
  );
  for (const { aggregateType, aggregateId } of streams.values()) {
    await transaction.snapshotStore.remove({ aggregateType, aggregateId });
  }
  await transaction.idempotencyStore.forget(personId);
  const { cancelledCommands, removedDeadLetters } = await scrubStores({
    transaction,
    keys: args.keys,
    aggregates: fresh.aggregates,
    personId,
    matcher: redactedMatcher(personId, values),
    disposable,
    processes:
      args.strict || (await args.storesWalked?.(checkpointStore)) === true
        ? undefined
        : args.processes,
  });
  const payload: PersonalDataRedactedPayload = {
    personId,
    events,
    categories: [
      ...new Set([
        ...values.map(({ category }) => category),
        ...resealed.flatMap(({ done }) => done.sealedBeside),
      ]),
    ].sort() as StoredCategoryName[],
    cancelledCommands,
    removedDeadLetters,
  };
  const event = await appendSystemEvent({
    eventStore: transaction.eventStore,
    categories: transaction.personalKeys,
    ids,
    clock,
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
    type: PERSONAL_DATA_REDACTED_EVENT,
    payload: await addressed(
      transaction,
      { type: PERSONAL_DATA_REDACTED_EVENT, payload },
      addressOf,
    ),
    context,
    person: personId,
    identity: { id: parts.next, timestamp: identity.timestamp },
  });
  const typesOf = (among: (key: string) => boolean): ReadonlySet<string> =>
    new Set(
      resealed.flatMap(({ done: { clear, event: sealed } }) =>
        clear.some(among) ? [qualifiedEventType(sealed.aggregateType, sealed.type)] : [],
      ),
    );
  const clearTypes = typesOf(() => true);
  if (clearTypes.size > 0) {
    const inForce = new Set(
      (await transaction.personalKeys.list(personId)).flatMap(({ retainedSince, key }) =>
        retainedSince === null ? [key.fingerprint] : [],
      ),
    );
    await recordSealedClear({
      checkpoints: checkpointStore,
      types: [...clearTypes],
      head: event.position,
      kept: typesOf((key) => !inForce.has(key)),
    });
  }
  if (blocked !== null) await checkpointStore.set(blockedRow, Date.parse(identity.timestamp));
  else if (inPart) await checkpointStore.remove(blockedRow);
  const dedupeKey = redactionScrubKey(event.id);
  await transaction.scheduler.schedule({
    dedupeKey,
    command: {
      type: REDACTION_SCRUB_COMMAND,
      aggregateId: personId,
      payload: {
        personId,
        position: event.position,
        values: await scrubbed(args.keys, { dedupeKey, personId }, values),
        types: [
          ...new Set(
            events.map(({ aggregateType, type }) => qualifiedEventType(aggregateType, type)),
          ),
        ],
      } satisfies RedactionScrubPayload,
    },
    executeAt: new Date(event.timestamp),
    scheduledAt: new Date(event.timestamp),
    context: causedBy(event),
  });
  const widened = resealed.flatMap(({ done }) =>
    done.widened.length === 0 ? [] : [{ eventId: done.event.id, fields: done.widened }],
  );
  return { event, payload, values, disposable, blocked, widened };
};
