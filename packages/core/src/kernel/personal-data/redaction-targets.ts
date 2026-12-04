import { ValidationError } from "../../contracts/errors.ts";
import type { RedactedEvent } from "../../modules/bounda-events.ts";
import type { ProcessStateEventType } from "../../modules/redaction.ts";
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
  (holder: Readonly<Record<string, unknown>>, field: string, personId: string): string | null;
}

// Why a redaction cannot reach the field by its envelope, `null` when the event holds it sealed
// for the person.
export const unsealedFor: UnsealedForFunction = (holder, field, personId) => {
  const stored = holder[field];
  if (stored === undefined) return `it holds no "${field}"`;
  if (!isSealed(stored)) return `it holds "${field}" in the clear`;
  return stored.$personal.person === personId
    ? null
    : `it holds "${field}" sealed for another person`;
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
// order asked. Throws `ValidationError` for none, for a target that is not one, and for a stream
// and type the app knows nothing of. Each field is checked against the stored event, by
// `checkReachable`.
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
    const { id, aggregateType, aggregateId, type, fields } = target;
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
    byId.set(id, {
      id,
      aggregateType,
      aggregateId,
      type,
      fields: [...new Set([...(known?.fields ?? []), ...fields])],
    });
  });
  return [...byId.values()];
};
