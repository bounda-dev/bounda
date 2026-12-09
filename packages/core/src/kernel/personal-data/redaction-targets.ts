import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_REDACTED_EVENT,
  type PersonalDataRedactedPayload,
  type RedactedEvent,
} from "../../modules/bounda-events.ts";
import { isRetiredProcess, isRetiredType } from "../aggregate/build-aggregates.ts";
import {
  type CurrentNamesArgs,
  commandsUnderCurrentNames,
  currentAggregateType,
  currentNamesIn,
  type StreamNamesNow,
  typeOfStored,
} from "../aggregate/lineage.ts";
import { probeContext, probedFrom, probeUpcasts } from "../aggregate/null-reads.ts";
import type { AggregateRuntime, AggregatesRuntime, ShapeRuntime } from "../aggregate/runtime.ts";
import { stateHistoryOf } from "../aggregate/stored-types.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { PROCESS_STATE_TYPES, processOfStream } from "../process/lifecycle.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { isSealed } from "./crypto.ts";
import type { PersonalMarks } from "./marks.ts";
import { differing } from "./older-shapes.ts";

export interface RedactionReachArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly aggregateType: string;
  readonly type: string;
}

// How a redaction finds the personal fields of an event: by what its type marks now, or, with
// `marks` `null`, by the sets the store recorded, for a retired type or a retired process's state,
// which no schema marks any more. Every field is reached by its envelope first.
export interface RedactionReach {
  readonly marks: PersonalMarks | null;
}

export interface RedactionReachFunction {
  (args: RedactionReachArgs): RedactionReach | null;
}

const NO_MARKS: PersonalMarks = { person: null, fields: [], categories: {} };

// What an event of that stream and type marks now: its payload's marks, or, for a process's
// lifecycle event that carries the state, the state's, none for one that marks nothing; `null`
// marks for a retired type and a retired process's state; `null` for a stream and type the app
// knows nothing of.
export const redactionReach: RedactionReachFunction = ({
  aggregates,
  processes,
  aggregateType,
  type,
}) => {
  if (isRetiredType(aggregates, aggregateType, type)) return { marks: null };
  const process = processOfStream(aggregateType);
  if (process !== null) {
    const known = processes.byName[process];
    return known !== undefined && PROCESS_STATE_TYPES.has(type)
      ? { marks: known.personal ?? NO_MARKS }
      : null;
  }
  const event = aggregates.byName[aggregateType]?.eventsByType[type];
  return event === undefined ? null : { marks: event.personal ?? NO_MARKS };
};

interface UnknownTargetArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly aggregateType: string;
}

// Why `redactionReach` knows nothing of the target's stream and type.
const unknownTarget = ({ aggregates, processes, aggregateType }: UnknownTargetArgs): string => {
  const process = processOfStream(aggregateType);
  if (process === null) return "the app has no such event type";
  return processes.byName[process] === undefined && !isRetiredProcess(aggregates, process)
    ? "the app runs no such process"
    : "it carries no state of the process";
};

export interface UnsealedForFunction {
  (
    holder: Readonly<Record<string, unknown>>,
    field: string,
    personId: string,
    // The field as the redaction asked for it, when the holder names its value otherwise.
    asked?: string,
  ): string | null;
}

// Why a redaction cannot reach the field by its envelope, `null` when the event holds it sealed
// for the person.
export const unsealedFor: UnsealedForFunction = (holder, field, personId, asked = field) => {
  const stored = holder[field];
  if (stored === undefined) return `it holds no "${asked}"`;
  const named = field === asked ? `"${field}"` : `"${field}", which "${asked}" comes from,`;
  if (!isSealed(stored)) return `it holds ${named} in the clear`;
  return stored.$personal.person === personId
    ? null
    : `it holds ${named} sealed for another person`;
};

export interface TargetUnderCurrentNameFunction {
  (names: StreamNamesNow, target: RedactedEvent): RedactedEvent;
}

// The target under the names its event reads as now, its type's as `typeOfStored` gives it, its
// aggregate's as `currentAggregateType` does: one named before a rename, by an export taken then or
// a ledger's entry, reaches the event all the same.
export const targetUnderCurrentName: TargetUnderCurrentNameFunction = (names, target) => {
  const type = typeOfStored({
    aggregates: names.aggregates,
    aggregateType: target.aggregateType,
    type: target.type,
  });
  const aggregateType = currentAggregateType(names, target.aggregateType);
  return type === target.type && aggregateType === target.aggregateType
    ? target
    : { ...target, aggregateType, type };
};

export interface HandedOutFunction {
  (names: StreamNamesNow, target: RedactedEvent): RedactedEvent;
}

// The fields of the shape `shape` reads that `fields`, named in its shape of schema version `from`,
// give, as probes of the upcasts tell them: each that holds what was read of one, and each `shape`
// marks that reads otherwise once they are `null`, as text joined of them does. `null` where one
// gives none, where the upcasts throw, and where they read what the probe cannot know: another
// field, or of the context anything but the name of the event they read, `named`, when `known`.
const carriedOnto = (
  shape: ShapeRuntime,
  from: number,
  fields: readonly string[],
  named: string,
  known: boolean,
): readonly string[] | null => {
  const strays = new Set<string>();
  const context = probeContext(named, strays);
  const probe = (nulled: ReadonlySet<string>) =>
    probeUpcasts({ upcasts: shape.upcasts, from, context, fields, nulled });
  const held = probe(new Set());
  const gone = probe(new Set(fields));
  if (known) strays.delete("type");
  if (
    held.threw !== undefined ||
    gone.threw !== undefined ||
    held.strays.size > 0 ||
    gone.strays.size > 0 ||
    strays.size > 0
  ) {
    return null;
  }
  if (!isRecord(held.shape) || !isRecord(gone.shape)) return null;
  const onto = new Set<string>();
  const given = new Set<string>();
  for (const [field, value] of Object.entries(held.shape)) {
    const origin = probedFrom(value);
    if (origin === null) continue;
    onto.add(field);
    given.add(origin);
  }
  const marked = shape.personal?.fields ?? [];
  for (const field of differing(held.shape, gone.shape)) {
    if (marked.includes(field)) onto.add(field);
  }
  return fields.every((field) => given.has(field)) ? [...onto] : null;
};

// The name a target names the event it reaches by is the one it is stored under where it is not
// the current one, or where no other name reads as that: a redaction records the stored one, and
// the intention it applies the one its code read it by.
const storedNameOf = (
  { lineage }: AggregateRuntime,
  target: RedactedEvent,
  type: string,
): string | null => {
  const names = [...lineage.values()].filter((each) => each.type === type).length;
  return target.type !== type || names <= 1 ? target.type : null;
};

interface TargetReading {
  readonly shape: ShapeRuntime;
  // The name the upcasts are told the event they read is stored under, and whether that is surely
  // it.
  readonly named: string;
  readonly known: boolean;
}

// What this code reads the fields of the target's event in, its type's module or its process's
// state; `null` for an event it has neither of.
const readingOf = (
  aggregates: Pick<AggregatesRuntime, "byName">,
  target: RedactedEvent,
  named: RedactedEvent,
): TargetReading | null => {
  const { aggregateType, type } = named;
  // A lifecycle event is never renamed: the type names it as stored.
  const state = stateHistoryOf({ aggregates, aggregateType, type });
  if (state !== null) return { shape: state, named: type, known: true };
  const aggregate = aggregates.byName[aggregateType];
  const event = aggregate?.eventsByType[type];
  if (aggregate === undefined || event === undefined) return null;
  const stored = storedNameOf(aggregate, target, type);
  return { shape: event, named: stored ?? type, known: stored !== null };
};

// A redaction's target as the runtime hands it out: under its type's current name and, where this
// code reads a schema version that names its fields, of the event's type or of the process state
// it carries, those fields in the shape it reads, through `current` or the upcasts, else in the
// latest naming it reads. The store and the forget ledger keep the target as recorded.
export const handedOut: HandedOutFunction = (names, target) => {
  const named = targetUnderCurrentName(names, target);
  const reading = readingOf(names.aggregates, target, named);
  if (reading === null) return named;
  const { current, ...recorded } = named;
  const read = reading.shape.schemaVersion;
  const naming =
    current !== undefined && current.schemaVersion <= read
      ? current
      : recorded.schemaVersion !== undefined && recorded.schemaVersion <= read
        ? { schemaVersion: recorded.schemaVersion, fields: recorded.fields }
        : null;
  if (naming === null) return named;
  if (naming.schemaVersion === read) {
    return current === undefined && named === target ? target : { ...recorded, ...naming };
  }
  const fields = carriedOnto(
    reading.shape,
    naming.schemaVersion,
    naming.fields,
    reading.named,
    reading.known,
  );
  return fields === null
    ? { ...recorded, ...naming }
    : { ...recorded, fields, schemaVersion: read };
};

// Each target as `as` gives it; the same array when none changes.
const targetsAs = (
  targets: readonly RedactedEvent[],
  as: (target: RedactedEvent) => RedactedEvent,
): readonly RedactedEvent[] => {
  const given = targets.map(as);
  return given.every((target, index) => target === targets[index]) ? targets : given;
};

// A forget ledger's entry with a redaction's targets as `as` gives them; the entry itself when none
// changes.
const entryAs = (
  entry: ForgetLedgerEntry,
  as: (target: RedactedEvent) => RedactedEvent,
): ForgetLedgerEntry => {
  if (entry.redaction === undefined) return entry;
  const events = targetsAs(entry.redaction.events, as);
  return events === entry.redaction.events
    ? entry
    : { ...entry, redaction: { ...entry.redaction, events } };
};

export interface HandedOutEntryFunction {
  (names: StreamNamesNow, entry: ForgetLedgerEntry): ForgetLedgerEntry;
}

// A forget ledger's entry as it is handed out: a redaction's targets as `handedOut` hands them out.
export const handedOutEntry: HandedOutEntryFunction = (names, entry) =>
  entryAs(entry, (target) => handedOut(names, target));

export interface EntryUnderCurrentNamesFunction {
  (names: StreamNamesNow, entry: ForgetLedgerEntry): ForgetLedgerEntry;
}

// A forget ledger's entry as the ledger keeps it, but a redaction's targets under their current
// names, as `targetUnderCurrentName` names them.
export const entryUnderCurrentNames: EntryUnderCurrentNamesFunction = (names, entry) =>
  entryAs(entry, (target) => targetUnderCurrentName(names, target));

export interface HandedOutPayloadFunction {
  (event: StoredEvent, args: CurrentNamesArgs): unknown;
}

// The payload of one of the runtime's events as it is handed out: a `PersonalDataRedacted`'s
// targets as `handedOut` hands them out and its commands under their current names, any other's as
// `currentNamesIn` names it. The same payload, by identity, when nothing changes.
export const handedOutPayload: HandedOutPayloadFunction = (event, args) => {
  if (event.aggregateType !== BOUNDA_AGGREGATE || event.type !== PERSONAL_DATA_REDACTED_EVENT) {
    return currentNamesIn(event, args);
  }
  const redacted = event.payload as PersonalDataRedactedPayload;
  if (!Array.isArray(redacted.events)) return event.payload;
  const events = targetsAs(redacted.events, (target) => handedOut(args, target));
  return commandsUnderCurrentNames(
    args.aggregates,
    events === redacted.events ? redacted : { ...redacted, events },
  );
};

export interface CheckRedactionTargetsArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly events: unknown;
}

export interface CheckRedactionTargetsFunction {
  (args: CheckRedactionTargetsArgs): readonly RedactedEvent[];
}

const isName = (value: unknown): value is string => typeof value === "string" && value !== "";

const invalid = (path: readonly (string | number)[], message: string): ValidationError =>
  new ValidationError(`redact ${message}`, [{ path: [...path], message }]);

// The targets of `redact(person, { events })`, each event once with its fields once each, in the
// order asked, under its current name, with the schema version of the current shape of the type,
// or of the state a process's lifecycle event carries, which names the fields as an export gives
// them, for a type this code has a module for. Throws `ValidationError` for none, for a target
// that is not one, and for a stream and type the app knows nothing of. Each field is checked
// against the stored event, by `checkReachable`.
export const checkRedactionTargets: CheckRedactionTargetsFunction = ({
  aggregates,
  processes,
  events,
}) => {
  if (!Array.isArray(events) || events.length === 0) {
    throw invalid(["events"], "needs the events whose fields to redact");
  }
  const byId = new Map<string, RedactedEvent>();
  events.forEach((target: unknown, index) => {
    const path = ["events", index];
    if (
      !isRecord(target) ||
      !isName(target.id) ||
      !isName(target.aggregateType) ||
      !isName(target.aggregateId) ||
      !isName(target.type)
    ) {
      throw invalid(path, "needs each event's aggregateType, aggregateId, type and id");
    }
    const { id, aggregateType, aggregateId, fields } = target;
    const type = typeOfStored({ aggregates, aggregateType, type: target.type });
    if (!Array.isArray(fields) || fields.length === 0 || !fields.every(isName)) {
      throw invalid([...path, "fields"], "needs the fields of each event to redact");
    }
    if (redactionReach({ aggregates, processes, aggregateType, type }) === null) {
      throw invalid(
        path,
        `cannot reach ${aggregateType}.${type}: ${unknownTarget({ aggregates, processes, aggregateType })}`,
      );
    }
    const known = byId.get(id);
    if (
      known !== undefined &&
      (known.aggregateType !== aggregateType ||
        known.aggregateId !== aggregateId ||
        known.type !== type)
    ) {
      throw invalid(path, `names the event ${id} twice, as two different events`);
    }
    const schemaVersion = (
      stateHistoryOf({ aggregates, aggregateType, type }) ??
      aggregates.byName[aggregateType]?.eventsByType[type]
    )?.schemaVersion;
    byId.set(id, {
      id,
      aggregateType,
      aggregateId,
      type,
      fields: [...new Set([...(known?.fields ?? []), ...fields])],
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
    });
  });
  return [...byId.values()];
};
