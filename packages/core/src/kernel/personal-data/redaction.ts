import type { StorageTransaction } from "../../adapter/adapter.ts";
import type { CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import {
  DEFAULT_PERSONAL_CATEGORY,
  type PersonalKeyStore,
  type SealedValue,
} from "../../adapter/storage/personal-key-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { SchemaAheadError, ValidationError } from "../../contracts/errors.ts";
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
import { typeOfStored } from "../aggregate/lineage.ts";
import type { AggregatesRuntime, EventRuntime } from "../aggregate/runtime.ts";
import { storedTypeOf } from "../aggregate/upcasting.ts";
import { scheduledCommandId } from "../command/pipeline.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { addressed } from "../recipients/addressing.ts";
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
import type { StoredCategoryName } from "./categories.ts";
import {
  heldCommandFields,
  type KeyOfFunction,
  openCommandPayload,
  sealedKeys,
} from "./commands.ts";
import {
  categoryOf,
  createDisposableKey,
  isSealed,
  type PersonalKey,
  seal,
  unseal,
} from "./crypto.ts";
import { openTextWith } from "./errors.ts";
import { withFreshMarks } from "./fresh-marks.ts";
import { fieldCategory, type PersonalMarks } from "./marks.ts";
import {
  changedBy,
  fedBy,
  type OlderShape,
  olderShapeOf,
  shapeHolding,
  sourcesOf,
} from "./older-shapes.ts";
import { lifecycleStateOf } from "./process-state.ts";
import { redactionReach, targetUnderCurrentName, unsealedFor } from "./redaction-targets.ts";
import { refusalRowOf } from "./redaction-withdrawal.ts";
import { chosenFor, keyOfChosen } from "./reseal-batches.ts";
import {
  createResealKeys,
  needsUpcastRewrite,
  type OpenSealedFunction,
  planUpcastRewrite,
  type ResealKeys,
  type UpcastPlan,
} from "./resealing.ts";
import { eventMarksOf } from "./stored-marks.ts";
import type { PersonalKeys } from "./wrapped-keys.ts";

// The scheduler command type of the runtime's entry that keeps what a redaction made unreadable,
// sealed as the events held it, until every read model has written `null` over its copies and
// every one that projects an event type it reached was rebuilt from after it: the worker drives
// those rebuilds and completes the entry then. It names no person, so a `forget` leaves it to that
// end, its values unreadable once their key is gone.
export const REDACTION_SCRUB_COMMAND: "bounda.RedactionScrub" = "bounda.RedactionScrub";

export interface RedactionScrubKeyFunction {
  (eventId: string): string;
}

export const redactionScrubKey: RedactionScrubKeyFunction = (eventId) => `redaction:${eventId}`;

// The payload of that entry: the old values as the events held them, under the person's keys,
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
  // The envelope the event held, `null` for a value it held in the clear.
  readonly sealed: SealedValue | null;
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
  readonly portOf: (port: string) => string;
  // Whether an event the store does not hold, of another type or about another person, and a
  // field it cannot reach, are refused with `ValidationError`, as a client asking for them is;
  // skipped otherwise, as a redaction applied again to a copy that predates the event is.
  readonly strict: boolean;
  // Whether a strict refusal commits its row in place of the redaction, as it does once a forget
  // ledger holds the intention; without, nothing could apply the intention, and it rolls back.
  readonly refusals: boolean;
  readonly rewrites: RewritesFunction;
}

export interface Redacted {
  readonly event: StoredEvent;
  readonly payload: PersonalDataRedactedPayload;
  readonly values: readonly RedactedValue[];
  // The key the values went in under, which no store keeps.
  readonly disposable: PersonalKey;
}

// The redaction the identity names is in the store already, committed by a reconciliation
// meanwhile.
export interface HeldRedaction {
  readonly held: StoredEvent;
}

// A strict redaction its transaction refused, which committed its refusal row and nothing else.
export interface RefusedRedaction {
  readonly refused: ValidationError;
}

// A redaction that is not strict and committed nothing: a field it asks of an event stored in an
// older shape comes from stored fields it cannot seal alone in that shape, as one that gives
// another field too or that the upcasts cannot read as `null`. Applied in part, it would count as
// applied and leave that field readable. Once no code before it runs, the event is written in its
// current shape, each field sealed where it is, when every field it asks is one of that shape; one
// it names as only an older shape holds it waits until the walk writes the event in its current
// shape, which holds nothing under that name.
export interface WaitingRedaction {
  readonly waiting: true;
  // Why this code can never apply the redaction whole: nothing will write the event in its current
  // shape, as the walk never writes one of a type that marks nothing now, or `forGood` holds.
  // `null` while something will.
  readonly blocked: ValidationError | null;
  // Why it is newer code's to apply: a target names its fields in a schema version past the one
  // this code reads its type in. It waits for that code whatever else it meets.
  readonly ahead: SchemaAheadError | null;
  // Whether no code, this or a later one, can ever apply it, whatever it waits for: a target names
  // its fields in a schema version older than the one its event is stored in, or will once the
  // walk writes the event in its current shape, onto whose fields this code cannot map them. A
  // stored version never goes back.
  readonly forGood: boolean;
}

// `null` when nothing asked for held a value a key of the person still opened, or the intention
// was refused before.
export type RedactOutcome = Redacted | HeldRedaction | RefusedRedaction | WaitingRedaction | null;

export interface RedactWithinFunction {
  (args: RedactWithinArgs): Promise<RedactOutcome>;
}

interface Resealed {
  readonly event: StoredEvent;
  readonly payload: unknown;
  readonly fields: readonly string[];
  // For an event written in its current shape first.
  readonly schemaVersion?: number;
}

// Whether an event stored in an older shape may be written in its current one now, as the
// backfill's walk tells it from the checkpoints: while an instance on other marks runs, as in a
// rolling deploy, it may not read that shape, and the event stays in the one it has.
export interface RewritesFunction {
  (checkpoints: Pick<CheckpointStore, "list">): Promise<boolean>;
}

// How a redaction writes an event stored in an older shape in its current one first, sealed as
// the walk writes it.
interface Rewriting {
  allowed(): Promise<boolean>;
  payload(plan: UpcastPlan, event: StoredEvent): Promise<unknown>;
}

interface Holding {
  readonly event: StoredEvent;
  readonly holder: Readonly<Record<string, unknown>>;
}

// The event the target names and what holds its fields, its payload or, for a process's lifecycle
// event, the state it carries; or why it cannot be redacted for the person.
const holdingOf = (
  event: StoredEvent | null,
  target: RedactedEvent,
  personId: string,
): Holding | string => {
  if (event === null) return "the store holds no such event";
  if (event.type !== target.type) return `it is a ${event.type}, not a ${target.type}`;
  if (event.person !== personId) return `it does not name the person ${personId}`;
  const holder =
    processOfStream(event.aggregateType) === null ? event.payload : lifecycleStateOf(event.payload);
  return isRecord(holder) ? { event, holder } : "it holds no fields";
};

const holdsValue = (value: unknown): boolean => value !== undefined && value !== null;

const refusal = (target: RedactedEvent, why: string): ValidationError =>
  new ValidationError(`redact cannot reach the event ${target.id}: ${why}`, [
    { path: ["events"], message: why },
  ]);

// A field a redaction seals for a field the target names.
interface ReachedField {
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

const asNamed = (marks: PersonalMarks | null, fields: readonly string[]): ReachedField[] =>
  fields.map((field) => ({ field, asked: field, category: markedCategory(marks, field) }));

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

interface ReachedTarget {
  readonly event: StoredEvent;
  // The payload, or, for a process's lifecycle event, the state it carries: for an event written
  // in its current shape first, that shape.
  readonly holder: Readonly<Record<string, unknown>>;
  readonly fields: readonly ReachedField[];
  // The schema version of the current shape an event stored in an older one is written in.
  readonly rewritten: number | null;
}

interface ReachTargetArgs {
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
  // The redaction's id, which a target only newer code reads tells; `null` where nothing tells it.
  readonly redaction: string | null;
}

// A target that applies nothing now, as `WaitingRedaction` tells, and what of its event a
// redaction could still make unreadable, whichever fields it names.
interface Unapplied {
  readonly blocked: ValidationError | null;
  readonly ahead: SchemaAheadError | null;
  readonly forGood: boolean;
  readonly held: ReachedTarget;
}

// The values of the event a redaction could make unreadable, whichever fields it names: each one
// sealed, which `sealableFields` takes where it is the person's under a key they hold, and each one
// in the clear that `takes` lets it seal.
const heldValues = (
  event: StoredEvent,
  holder: Readonly<Record<string, unknown>>,
  takes: (field: string) => boolean,
): ReachedTarget => ({
  event,
  holder,
  fields: Object.keys(holder)
    .filter((field) => holdsValue(holder[field]) && (isSealed(holder[field]) || takes(field)))
    .map((field) => ({ field, asked: field, category: DEFAULT_PERSONAL_CATEGORY })),
  rewritten: null,
});

// The fields of the current shape that those a target names in an earlier one give, `null` where
// that cannot be told, where they give none, or where one of them is given by a field of that
// shape it does not name too, which sealing it would take with it.
const mappedOnto = (
  older: OlderShape,
  read: Readonly<Record<string, unknown>>,
  shapes: readonly unknown[],
  upTo: number,
  fields: readonly string[],
): readonly string[] | null => {
  const fed = (at: number, field: string) => fedBy({ shape: older, payload: read, at, field });
  const onto = new Set<string>();
  for (const field of fields) {
    const at = shapeHolding(shapes.slice(0, upTo + 1), field);
    // Left, as `reachOlder` leaves a field the event does not hold.
    if (at === null) continue;
    const given = fed(at, field);
    if (given === null) return null;
    for (const name of given) onto.add(name);
  }
  const named = shapes[upTo];
  if (!isRecord(named)) return null;
  const shared = Object.keys(named).some(
    (other) =>
      !fields.includes(other) && fed(upTo, other)?.some((name) => onto.has(name)) !== false,
  );
  return shared || onto.size === 0 ? null : [...onto];
};

const openedIn = async (
  holder: Readonly<Record<string, unknown>>,
  open: OpenSealedFunction,
): Promise<Record<string, unknown>> => {
  const opened: Record<string, unknown> = { ...holder };
  for (const [field, value] of Object.entries(holder)) {
    if (isSealed(value)) opened[field] = (await open(value))?.value ?? null;
  }
  return opened;
};

interface OlderReach {
  readonly args: ReachTargetArgs;
  readonly event: StoredEvent;
  readonly marks: PersonalMarks | null;
  readonly holder: Readonly<Record<string, unknown>>;
  readonly older: OlderShape;
  // The index, among the shapes from the stored one, of the one the target names its fields in, as
  // its schema version tells; `null` for a target that records none.
  readonly named: number | null;
}

// An event stored in an older shape, whose fields a target names as an export gives them, in the
// current shape, or as one of its earlier shapes, a ledger's entry from then, held them: each in
// the latest shape that holds it up to the one its schema version names. Named all in the current
// shape, or, named in an earlier one, given each by fields of the current shape that give nothing
// else, it is written in it first, as the walk writes it, unless the walk would wait; otherwise
// each field is reached by the stored fields its value comes from.
const reachOlder = async ({
  args: { personId, target, strict, open, rewriting, aggregates },
  event,
  marks,
  holder,
  older,
  named,
}: OlderReach): Promise<ReachedTarget | Unapplied | null> => {
  const read = open === null ? holder : await openedIn(holder, open);
  const shapes = older.shapesOf(read);
  const values = Object.keys(holder).filter((field) => holdsValue(holder[field]));
  const sealed = new Set(values.filter((field) => isSealed(holder[field])));
  // Read without its keys, where the upcasts cannot read the envelopes: any value it holds may be
  // one a field asked for comes from.
  const anyValue: ReachedTarget = {
    event,
    holder,
    fields: values.map((field) => ({ field, asked: field, category: DEFAULT_PERSONAL_CATEGORY })),
    rewritten: null,
  };
  if (shapes === null) {
    if (strict) throw refusal(target, "its upcasts cannot read what it holds");
    return open === null ? anyValue : null;
  }
  const current = shapes.at(-1);
  const last = shapes.length - 1;
  const upTo = named ?? last;
  // With every field asked in the current shape, the event is written in it, as the walk writes it,
  // now or once no code before it runs: a field the stored shape cannot give up alone waits for
  // that. Named in an earlier shape, a name the current one holds may be another field's since.
  const onto = (): readonly string[] | null => {
    if (upTo < last) return mappedOnto(older, read, shapes, upTo, target.fields);
    return isRecord(current) && target.fields.every((field) => current[field] !== undefined)
      ? target.fields
      : null;
  };
  const fieldsNow = rewriting === null ? null : onto();
  const plan =
    fieldsNow === null ? null : planUpcastRewrite({ event, aggregates, person: personId });
  if (rewriting !== null && fieldsNow !== null && plan !== null && (await rewriting.allowed())) {
    const payload = await rewriting.payload(plan, event);
    if (isRecord(payload)) {
      const fields = asNamed(marks, fieldsNow);
      if (strict) checkFields(payload, fields, target, personId);
      return { event, holder: payload, fields, rewritten: plan.schemaVersion };
    }
  }
  const recorded = aggregates.storedMarks.of(event.aggregateType, event.type);
  const marked = new Set(
    values.filter(
      (field) =>
        markedCategory(marks, field) !== null ||
        recorded.some((set) => set?.fields.includes(field) === true),
    ),
  );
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
  // A wait ends once the event is written in its current shape: by the walk, which writes every
  // event of a type that marks a field, or by this redaction once no code before it runs. Not for a
  // target named in an earlier shape whose fields `onto` maps to none of the current one alone:
  // written in it, the event is stored past the version the target names. Told only where `onto`
  // was asked.
  const waits = (why: string): Unapplied => {
    const forGood = upTo < last && fieldsNow === null && rewriting !== null;
    return {
      blocked:
        forGood || !needsUpcastRewrite({ event, aggregates })
          ? runtimeText(refusal(target, why))
          : null,
      ahead: null,
      forGood,
      held: heldValues(event, holder, (field) => candidates.includes(field)),
    };
  };
  const reached = new Map<string, ReachedField>();
  for (const asked of target.fields) {
    const at = shapeHolding(shapes.slice(0, upTo + 1), asked);
    if (at === null) {
      if (strict) throw refusal(target, `it holds no "${asked}"`);
      continue;
    }
    const derived = at === last ? markedCategory(marks, asked) : null;
    const sources =
      at === 0
        ? {
            ...(older.shapesOf(read, new Set([asked])) === null
              ? // Sealed for good, it would read as `null`, which the upcasts cannot read: never taken.
                { fields: [], unread: true }
              : { fields: [asked], unread: false }),
            selectors: [],
            unsure: false,
            held: true,
          }
        : sourcesOf({
            shape: older,
            payload: read,
            candidates,
            sealed,
            marked,
            at,
            field: asked,
          });
    if (sources.unread || sources.unsure) {
      const why = sources.unread
        ? `its upcasts cannot read "${asked}" once what it comes from is gone`
        : `it cannot tell which of the fields "${asked}" comes from holds its value`;
      if (strict) throw refusal(target, why);
      if (open === null) return anyValue;
      return waits(why);
    }
    if (sources.fields.length === 0 && strict) {
      if (derived === null) throw refusal(target, `it holds "${asked}" in the clear`);
      // Marked now, but made of nothing a redaction can seal: resolving would leave it readable.
      if (sources.held) {
        throw refusal(target, `its upcasts make "${asked}" of nothing it holds for the person`);
      }
    }
    const fields = sources.fields.map((field) => ({
      field,
      asked,
      category: categoryOf(field, derived, sources.selectors),
    }));
    if (strict) checkFields(holder, fields, target, personId);
    // Sealed for good, they would take with them what else the shape makes of them: a client asks
    // for that too, or waits for code that writes the event in its current shape.
    const other = changedBy({
      shape: older,
      payload: read,
      at,
      nulled: new Set(sources.fields),
    }).find((field) => !target.fields.includes(field));
    if (other !== undefined) {
      const why = `redacting "${asked}" would also change "${other}"`;
      if (strict) throw refusal(target, why);
      return waits(why);
    }
    for (const found of fields) if (!reached.has(found.field)) reached.set(found.field, found);
  }
  // Read without its keys, the upcasts read an envelope as it is, not as what it holds, as
  // `contact?.address` reads one as a contact without an address: any may be what a field comes
  // from.
  if (open === null) {
    for (const field of sealed) {
      if (!reached.has(field)) {
        reached.set(field, { field, asked: field, category: DEFAULT_PERSONAL_CATEGORY });
      }
    }
  }
  return { event, holder, fields: [...reached.values()], rewritten: null };
};

// What this code runs of the event's type; `null` for one it has no module for, as a retired type,
// whose fields are read as stored whatever schema version a target names them in.
const moduleOf = (aggregates: AggregatesRuntime, event: StoredEvent): EventRuntime | null => {
  if (event.metadata.system) return null;
  const { aggregateType } = event;
  const type = typeOfStored({ aggregates, aggregateType, type: event.type });
  return aggregates.byName[aggregateType]?.eventsByType[type] ?? null;
};

// The target's event with the fields a redaction seals for it, `null` for one a redaction leaves:
// one the store does not hold, of another type or person, or that holds nothing. `strict` refuses
// those, and a field `checkFields` refuses. Its fields are read in the shape its schema version
// names: one past what this code reads is newer code's, as an event that code wrote is, and one
// older than the event's stored shape names fields no upcaster reads back.
const reachTarget = async (args: ReachTargetArgs): Promise<ReachedTarget | Unapplied | null> => {
  const { eventStore, aggregates, processes, personId, target, strict } = args;
  const holding = holdingOf(
    await eventStore.readOne({
      aggregateType: target.aggregateType,
      aggregateId: target.aggregateId,
      eventId: target.id,
    }),
    targetUnderCurrentName(aggregates, target),
    personId,
  );
  if (typeof holding === "string") {
    if (strict) throw refusal(target, holding);
    return null;
  }
  const { event, holder } = holding;
  // A retired type, which no schema marks, is marked by the sets the store recorded for it.
  const marks =
    redactionReach({ aggregates, processes, aggregateType: event.aggregateType, type: event.type })
      ?.marks ?? eventMarksOf({ aggregates, event });
  // Named by other code, its fields may be any of the event's.
  const held = () => heldValues(event, holder, () => true);
  const upcast = moduleOf(aggregates, event);
  const version = target.schemaVersion;
  const stored = event.metadata.schemaVersion;
  if (upcast !== null && version !== undefined && version > upcast.schemaVersion) {
    const ahead = new SchemaAheadError({
      eventId: event.id,
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
      type: storedTypeOf(event),
      position: event.position,
      schemaVersion: version,
      known: upcast.schemaVersion,
      ...(args.redaction === null ? {} : { redaction: args.redaction }),
    });
    return { blocked: null, ahead, forGood: false, held: held() };
  }
  // Written by newer code, as in a rolling deploy, the event is that code's to read.
  if (upcast !== null && stored > upcast.schemaVersion) {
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
    return { blocked: null, ahead, forGood: false, held: held() };
  }
  // Never strict: a client names its fields in the version this code reads, which is past no
  // version stored here.
  if (upcast !== null && version !== undefined && version < stored) {
    const why = `it names its fields as schema version ${version} held them, and is stored in version ${stored} since, which no upcaster reads back`;
    return { blocked: runtimeText(refusal(target, why)), ahead: null, forGood: true, held: held() };
  }
  // A process's lifecycle event is of no aggregate, so never in an older shape.
  const older = olderShapeOf({ event, aggregates });
  const named = version === undefined ? null : version - stored;
  if (older !== null) return reachOlder({ args, event, marks, holder, older, named });
  const fields = asNamed(marks, target.fields);
  if (strict) checkFields(holder, fields, target, personId);
  return { event, holder, fields, rewritten: null };
};

// Opens a value under the key its envelope names, of any person, while they still hold it.
const openerOf =
  (keys: Pick<PersonalKeys, "opened">): OpenSealedFunction =>
  async (sealed) => {
    const key = await keys.opened(sealed.$personal.person, sealed.$personal.key);
    return key === null ? null : { value: await unseal({ key, sealed }) };
  };

const once = <Value>(read: () => Promise<Value>): (() => Promise<Value>) => {
  let value: Promise<Value> | undefined;
  return () => {
    value ??= read();
    return value;
  };
};

export interface CheckReachableArgs {
  // The store as written, which holds the envelopes and the marks recorded.
  readonly eventStore: Pick<EventStore, "readOne" | "marksOf" | "types">;
  readonly checkpoints: Pick<CheckpointStore, "list">;
  // The person's keys as the kernel reads them, unwrapped: an event stored in an older shape is
  // read through its upcasts as its export gives it.
  readonly keys: Pick<PersonalKeys, "opened">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly rewrites: RewritesFunction;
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
  keys,
  aggregates: started,
  processes,
  rewrites,
  personId,
  targets,
}) => {
  const aggregates = await withFreshMarks({ eventStore, aggregates: started });
  const open = openerOf(keys);
  // Sealed under a key no store keeps: what is checked is only whom each field is sealed for.
  const rewriting: Rewriting = {
    allowed: once(() => rewrites(checkpoints)),
    payload: async (plan) => {
      const opened = await plan.opened(open);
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
      redaction: null,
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
  readonly eventStore: Pick<EventStore, "readOne" | "marksOf" | "types">;
  // The store as written: a key it finds is one the person's keys open.
  readonly keys: Pick<PersonalKeyStore, "find">;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly personId: string;
  readonly targets: readonly RedactedEvent[];
}

export interface RedactionSealsFunction {
  (args: RedactionSealsArgs): Promise<boolean>;
}

// Whether `redactWithin` applying the redaction again would make a field unreadable, now or once it
// no longer waits, without opening a key: what decides whether a redaction's intention still
// applies. Of an event stored in an older shape, the upcasts read its envelopes as they are, and
// any envelope a key the person holds opens counts; where they cannot read them, any value held in
// the clear too. Of a target that waits, or that this code can never apply, any of its event's
// values `heldValues` finds that is still the person's to seal counts, as code that can apply it
// would find it; of a redaction no code can ever apply, as `WaitingRedaction.forGood` tells, none.
export const redactionSeals: RedactionSealsFunction = async ({
  keys,
  personId,
  targets,
  ...rest
}) => {
  const aggregates = await withFreshMarks(rest);
  const reached: (ReachedTarget | Unapplied)[] = [];
  for (const target of targets) {
    const found = await reachTarget({
      ...rest,
      aggregates,
      personId,
      target,
      strict: false,
      open: null,
      rewriting: null,
      redaction: null,
    });
    if (found !== null) reached.push(found);
  }
  if (reached.some((found) => "held" in found && found.forGood)) return false;
  for (const found of reached) {
    const fields = await sealableFields(
      "held" in found ? found.held : found,
      personId,
      (fingerprint) => keys.find(personId, fingerprint),
    );
    if (fields.length > 0) return true;
  }
  return false;
};

// Seals under `disposable`, in place of the holder, every field `sealableFields` finds; what they
// held goes to `values`.
const redactFields = async (
  args: RedactWithinArgs,
  reached: ReachedTarget,
  disposable: PersonalKey,
  values: RedactedValue[],
): Promise<{ readonly holder: Record<string, unknown>; readonly fields: readonly string[] }> => {
  const { personId, keys } = args;
  const resealed: Record<string, unknown> = { ...reached.holder };
  const fields: string[] = [];
  const sealable = await sealableFields(reached, personId, (fingerprint) =>
    keys.opened(personId, fingerprint),
  );
  for (const found of sealable) {
    const redacted: RedactedValue =
      found.sealed === null
        ? { category: found.category, value: found.clear, sealed: null }
        : {
            category: categoryOf(found.sealed),
            value: await unseal({ key: found.key, sealed: found.sealed }),
            sealed: found.sealed,
          };
    resealed[found.field] = await seal({
      key: disposable,
      person: personId,
      category: redacted.category,
      value: redacted.value,
      redacted: true,
    });
    values.push(redacted);
    fields.push(found.field);
  }
  return { holder: resealed, fields };
};

const resealEvent = async (
  args: RedactWithinArgs,
  target: RedactedEvent,
  reading: Pick<ReachTargetArgs, "open" | "rewriting">,
  disposable: PersonalKey,
  values: RedactedValue[],
): Promise<Resealed | Unapplied | null> => {
  const reached = await reachTarget({
    eventStore: args.transaction.eventStore,
    aggregates: args.aggregates,
    processes: args.processes,
    personId: args.personId,
    target,
    strict: args.strict,
    redaction: args.identity.id,
    ...reading,
  });
  if (reached === null || "held" in reached) return reached;
  const done = await redactFields(args, reached, disposable, values);
  if (done.fields.length === 0) return null;
  const { event, rewritten } = reached;
  return {
    event,
    payload:
      processOfStream(event.aggregateType) === null
        ? done.holder
        : { ...(event.payload as object), state: done.holder },
    fields: done.fields,
    ...(rewritten === null ? {} : { schemaVersion: rewritten }),
  };
};

export interface RedactedMatcher {
  // Whether a value equals one redacted, as JSON keeps it.
  equal(value: unknown): boolean;
  // Whether a value equals one redacted or holds one somewhere in its text, as `expectRedacted`
  // finds a value: what was derived from an old value, as a greeting quoting it, goes with it.
  holds(value: unknown): boolean;
  // Whether a text holds one, the same way.
  quotedIn(text: string): boolean;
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
): boolean =>
  isRecord(payload) &&
  fields.some((field) => payload[field] !== undefined && matcher.holds(payload[field]));

export interface ScrubStoresArgs {
  readonly transaction: Pick<StorageTransaction, "scheduler" | "deadLetterStore">;
  readonly keys: PersonalKeys;
  readonly aggregates: AggregatesRuntime;
  readonly personId: string;
  readonly matcher: RedactedMatcher;
  readonly disposable: PersonalKey;
}

export interface ScrubbedStores {
  readonly cancelledCommands: readonly CancelledCommand[];
  readonly removedDeadLetters: readonly RemovedDeadLetter[];
}

export interface ScrubStoresFunction {
  (args: ScrubStoresArgs): Promise<ScrubbedStores>;
}

// The fields of a stored payload that hold the person's data, opened.
const heldOpened = async (
  { keys, aggregates, personId }: ScrubStoresArgs,
  keyOf: KeyOfFunction,
  type: string,
  stored: unknown,
): Promise<{ readonly payload: unknown; readonly fields: readonly string[] }> => {
  const { payload, envelopes } = await openCommandPayload({ payload: stored, keys, keyOf });
  const marks = aggregates.commandsByType[type]?.command.personal ?? null;
  return { payload, fields: heldCommandFields({ marks, payload, envelopes, person: personId }) };
};

// The scheduled commands whose fields of the person hold a redacted value are cancelled: a command
// acting on a value its person said is wrong is what the redaction stops.
const cancelHolding = async (
  args: ScrubStoresArgs,
  keyOf: KeyOfFunction,
): Promise<readonly CancelledCommand[]> => {
  const { transaction, personId, matcher } = args;
  const cancelled: CancelledCommand[] = [];
  for (const entry of await transaction.scheduler.listByPerson({ person: personId })) {
    const { payload, fields } = await heldOpened(
      args,
      keyOf,
      entry.command.type,
      entry.command.payload,
    );
    if (!holdsRedacted(payload, fields, matcher)) continue;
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
  for (const letter of await transaction.deadLetterStore.listByPerson({ person: personId })) {
    if (letter.kind === "scheduled") {
      const { payload, fields } = await heldOpened(args, keyOf, letter.handler, letter.payload);
      if (holdsRedacted(payload, fields, matcher)) {
        await transaction.deadLetterStore.remove(letter.id);
        removed.push({ id: letter.id, commandType: letter.handler });
        continue;
      }
    }
    const text = await quotingText(letter, open, matcher, personId, disposable);
    if (text === null) continue;
    await transaction.deadLetterStore.reseal(letter.id, {
      person: letter.person,
      ...(letter.statePerson === undefined ? {} : { statePerson: letter.statePerson }),
      ...(letter.readPersons === undefined ? {} : { readPersons: letter.readPersons }),
      ...text,
      ...(letter.payload === undefined ? {} : { payload: letter.payload }),
      ...(letter.persons === undefined ? {} : { persons: letter.persons }),
    });
  }
  return removed;
};

// What the person's scheduled commands and dead letters hold of the values redacted: a command
// whose payload holds one is cancelled and a scheduled command's letter is removed, as a
// forgetting cancels and removes them, and a letter whose error text quotes one has its text
// sealed for good.
export const scrubStores: ScrubStoresFunction = async (args) => {
  const keyOf = sealedKeys(args.keys);
  return {
    cancelledCommands: await cancelHolding(args, keyOf),
    removedDeadLetters: await sealLetters(args, keyOf),
  };
};

export interface ErrorText {
  readonly errorMessage: string | SealedValue;
  readonly errorStack?: string | SealedValue;
}

export interface QuotingTextFunction {
  (
    stored: ErrorText,
    open: (value: string | SealedValue) => Promise<string | null>,
    matcher: RedactedMatcher,
    personId: string,
    disposable: PersonalKey,
  ): Promise<ErrorText | null>;
}

// An error's text sealed for good when its message or its stack, as opened, quotes a redacted
// value; `null` when neither does.
export const quotingText: QuotingTextFunction = async (
  { errorMessage, errorStack },
  open,
  matcher,
  personId,
  disposable,
) => {
  const message = await open(errorMessage);
  const stack = errorStack === undefined ? null : await open(errorStack);
  if (![message, stack].some((text) => text !== null && matcher.quotedIn(text))) return null;
  const sealed = (text: string | null) =>
    seal({
      key: disposable,
      person: personId,
      category: DEFAULT_PERSONAL_CATEGORY,
      value: text,
      redacted: true,
    });
  return {
    errorMessage: await sealed(message),
    ...(errorStack === undefined ? {} : { errorStack: await sealed(stack) }),
  };
};

// What the read models open to write over: each old value as the event held it, and one it held
// in the clear sealed under the person's key in force of its category, which any copy of it in a
// read model is under; none when they hold none, so no read model holds it readable.
const scrubbed = async (
  keys: PersonalKeys,
  personId: string,
  values: readonly RedactedValue[],
): Promise<readonly SealedValue[]> => {
  const sealed: SealedValue[] = [];
  for (const { category, value, sealed: envelope } of values) {
    if (envelope !== null) {
      sealed.push(envelope);
      continue;
    }
    const key = await keys.held(personId, category);
    if (key !== null) sealed.push(await seal({ key, person: personId, category, value }));
  }
  return sealed;
};

// Written in its current shape as the walk writes it, in the transaction that redacts it, which a
// store runs one at a time with the walk's: each value under the key the walk would choose.
const rewritingIn = (
  transaction: StorageTransaction,
  keys: ResealKeys,
  rewrites: RewritesFunction,
): Rewriting => ({
  allowed: once(() => rewrites(transaction.checkpointStore)),
  payload: async (plan, event) => {
    const opened = await plan.opened(keys.open);
    const chosen = await chosenFor(opened.categories, (category) =>
      keys.event(plan.person, category, event.position),
    );
    return opened.seal(keyOfChosen(chosen));
  },
});

// Seals for good, in place, the fields the targets name that hold a value the person's keys still
// open, each under a key made for the redaction and let go at once, and appends
// `PersonalDataRedacted` with the identity given. In the same transaction the snapshots of those
// streams go and the person's remembered answers are erased, the scheduled commands and dead
// letters whose payload holds an old value go, the letters whose text quotes one are sealed for
// good, and the old values wait, as the events held them, for the read models to write over their
// copies. One that is not strict and cannot apply a target whole applies none, as
// `WaitingRedaction` tells.
export const redactWithin: RedactWithinFunction = async (args) => {
  const { transaction, ids, clock, personId, identity, context, targets, portOf } = args;
  const applied = await transaction.eventStore.readOne({
    aggregateType: BOUNDA_AGGREGATE,
    aggregateId: personId,
    eventId: identity.id,
  });
  if (applied !== null) return { held: applied };
  if ((await transaction.checkpointStore.get(refusalRowOf(identity.id))) > 0) return null;
  // A retired type's values are redacted as the marks the store holds say, read in the transaction
  // that writes, which runs one at a time with the one a walk records its sets sealed in.
  const fresh = {
    ...args,
    aggregates: await withFreshMarks({
      eventStore: transaction.eventStore,
      aggregates: args.aggregates,
    }),
  };
  const resealKeys = createResealKeys({ transaction, keys: args.keys });
  const reading = {
    open: resealKeys.open,
    rewriting: rewritingIn(transaction, resealKeys, args.rewrites),
  };
  const disposable = await createDisposableKey();
  const values: RedactedValue[] = [];
  const resealed: Resealed[] = [];
  const events: RedactedEvent[] = [];
  // Every target is reached before anything is written, so a refusal commits its row alone, and
  // the first that newer code applies, or else that this code can never apply, is told over one
  // that waits.
  const unapplied: Unapplied[] = [];
  try {
    for (const target of targets) {
      const done = await resealEvent(fresh, target, reading, disposable, values);
      if (done === null) continue;
      if ("held" in done) {
        unapplied.push(done);
        continue;
      }
      resealed.push(done);
      // Under the name the store holds the event under, which code from before a rename knows too,
      // and the schema version of the shape the fields sealed are named in.
      events.push({
        ...target,
        type: storedTypeOf(done.event),
        fields: done.fields,
        schemaVersion: done.schemaVersion ?? done.event.metadata.schemaVersion,
      });
    }
  } catch (error) {
    if (!(args.strict && args.refusals && error instanceof ValidationError)) throw error;
    await transaction.checkpointStore.set(
      refusalRowOf(identity.id),
      Date.parse(identity.timestamp),
    );
    return { refused: error };
  }
  if (unapplied.length > 0) {
    const told =
      unapplied.find(({ forGood }) => forGood) ?? unapplied.find(({ blocked }) => blocked !== null);
    return {
      waiting: true,
      blocked: told?.blocked ?? null,
      ahead: unapplied.find(({ ahead }) => ahead !== null)?.ahead ?? null,
      forGood: told?.forGood ?? false,
    };
  }
  if (resealed.length === 0) return null;
  await transaction.eventStore.reseal(
    resealed.map(({ event, payload, schemaVersion }) => ({
      position: event.position,
      payload,
      person: event.person,
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
    })),
  );
  // A snapshot folded from the old value would hand it to the next command.
  const streams = new Set<string>();
  for (const { event } of resealed) {
    const stream = JSON.stringify([event.aggregateType, event.aggregateId]);
    if (processOfStream(event.aggregateType) !== null || streams.has(stream)) continue;
    streams.add(stream);
    await transaction.snapshotStore.remove({
      aggregateType: event.aggregateType,
      aggregateId: event.aggregateId,
    });
  }
  await transaction.idempotencyStore.forget(personId, []);
  const { cancelledCommands, removedDeadLetters } = await scrubStores({
    transaction,
    keys: args.keys,
    aggregates: args.aggregates,
    personId,
    matcher: redactedMatcher(personId, values),
    disposable,
  });
  const payload: PersonalDataRedactedPayload = {
    personId,
    events,
    categories: [...new Set(values.map(({ category }) => category))].sort() as StoredCategoryName[],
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
    payload: await addressed(transaction, { type: PERSONAL_DATA_REDACTED_EVENT, payload }, portOf),
    context,
    person: personId,
    identity,
  });
  await transaction.scheduler.schedule({
    dedupeKey: redactionScrubKey(event.id),
    command: {
      type: REDACTION_SCRUB_COMMAND,
      aggregateId: personId,
      payload: {
        personId,
        position: event.position,
        values: await scrubbed(args.keys, personId, values),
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
  return { event, payload, values, disposable };
};
