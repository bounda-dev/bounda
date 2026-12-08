import type { ForgetLedgerEntry } from "../../adapter/storage/forget-ledger.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { RedactedEvent } from "../../modules/bounda-events.ts";
import type { ProcessStateEventType } from "../../modules/redaction.ts";
import { typeOfStored } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { PROCESS_STATE_EVENTS, processOfStream } from "../process/lifecycle.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { isSealed } from "./crypto.ts";
import type { PersonalMarks } from "./marks.ts";

export interface RedactionReachArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly aggregateType: string;
  readonly type: string;
}

// How a redaction finds the personal fields of an event: by what its type marks now, or, with
// `marks` `null`, by the sets the store recorded, for a type its aggregate retired, which no schema
// marks any more. Every field is reached by its envelope first.
export interface RedactionReach {
  readonly marks: PersonalMarks | null;
}

export interface RedactionReachFunction {
  (args: RedactionReachArgs): RedactionReach | null;
}

const NO_MARKS: PersonalMarks = { person: null, fields: [], categories: {} };

// What an event of that stream and type marks now: its payload's marks, or, for a process's
// lifecycle event that carries the state, the state's, none for one that marks nothing; `null`
// marks for a retired type; `null` for a stream and type the app knows nothing of.
export const redactionReach: RedactionReachFunction = ({
  aggregates,
  processes,
  aggregateType,
  type,
}) => {
  const process = processOfStream(aggregateType);
  if (process !== null) {
    const known = processes.byName[process];
    return known !== undefined && PROCESS_STATE_EVENTS.includes(type as ProcessStateEventType)
      ? { marks: known.personal ?? NO_MARKS }
      : null;
  }
  const aggregate = aggregates.byName[aggregateType];
  const event = aggregate?.eventsByType[type];
  if (event !== undefined) return { marks: event.personal ?? NO_MARKS };
  return aggregate?.retired.has(type) === true ? { marks: null } : null;
};

interface UnknownTargetArgs {
  readonly processes: Pick<ProcessesRuntime, "byName">;
  readonly aggregateType: string;
}

// Why `redactionReach` knows nothing of the target's stream and type.
const unknownTarget = ({ processes, aggregateType }: UnknownTargetArgs): string => {
  const process = processOfStream(aggregateType);
  if (process === null) return "the app has no such event type";
  return processes.byName[process] === undefined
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
  (aggregates: Pick<AggregatesRuntime, "byName">, target: RedactedEvent): RedactedEvent;
}

// The target under the name its event reads as now, as `typeOfStored` gives it: one named before a
// rename, by an export taken then or a ledger's entry, reaches the event all the same.
export const targetUnderCurrentName: TargetUnderCurrentNameFunction = (aggregates, target) => {
  const type = typeOfStored({ aggregates, aggregateType: target.aggregateType, type: target.type });
  return type === target.type ? target : { ...target, type };
};

export interface TargetsUnderCurrentNamesFunction {
  (
    aggregates: Pick<AggregatesRuntime, "byName">,
    targets: readonly RedactedEvent[],
  ): readonly RedactedEvent[];
}

// Each target as `targetUnderCurrentName` names it; the same array when none changes.
export const targetsUnderCurrentNames: TargetsUnderCurrentNamesFunction = (aggregates, targets) => {
  const named = targets.map((target) => targetUnderCurrentName(aggregates, target));
  return named.every((target, index) => target === targets[index]) ? targets : named;
};

export interface EntryUnderCurrentNamesFunction {
  (aggregates: Pick<AggregatesRuntime, "byName">, entry: ForgetLedgerEntry): ForgetLedgerEntry;
}

// A forget ledger's entry as it is handed out: a redaction's targets under their current names, as
// `targetsUnderCurrentNames` names them; the entry itself when none changes.
export const entryUnderCurrentNames: EntryUnderCurrentNamesFunction = (aggregates, entry) => {
  if (entry.redaction === undefined) return entry;
  const events = targetsUnderCurrentNames(aggregates, entry.redaction.events);
  return events === entry.redaction.events
    ? entry
    : { ...entry, redaction: { ...entry.redaction, events } };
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
// order asked, under its current name, with the schema version of the type's current shape, which
// names the fields as an export gives them, for a type this code has a module for. Throws
// `ValidationError` for none, for a target that is not one, and for a stream and type the app knows
// nothing of. Each field is checked against the stored event, by `checkReachable`.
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
        `cannot reach ${aggregateType}.${type}: ${unknownTarget({ processes, aggregateType })}`,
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
    const schemaVersion = aggregates.byName[aggregateType]?.eventsByType[type]?.schemaVersion;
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
