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

// How a redaction finds the personal fields of an event: by what its type marks, or, with `marks`
// `null`, by the envelopes the stored event holds, for a type its aggregate retired, which no
// schema marks any more.
export interface RedactionReach {
  readonly marks: PersonalMarks | null;
}

export interface RedactionReachFunction {
  (args: RedactionReachArgs): RedactionReach | null;
}

// What an event of that stream and type marks: its payload's marks, or, for a process's lifecycle
// event that carries the state, the state's; its envelopes for a retired type; `null` for an
// event that marks nothing redact reaches.
export const redactionReach: RedactionReachFunction = ({
  aggregates,
  processes,
  aggregateType,
  type,
}) => {
  const process = processOfStream(aggregateType);
  const marks =
    process === null
      ? aggregates.byName[aggregateType]?.eventsByType[type]?.personal
      : PROCESS_STATE_EVENTS.includes(type as ProcessStateEventType)
        ? processes.byName[process]?.personal
        : null;
  if (marks !== undefined && marks !== null) return { marks };
  return aggregates.byName[aggregateType]?.retired.has(type) === true ? { marks: null } : null;
};

export interface UnsealedForFunction {
  (holder: Readonly<Record<string, unknown>>, field: string, personId: string): string | null;
}

// Why a redaction by envelope cannot reach the field, `null` when the event holds it sealed for
// the person: one held in the clear, or for another person, has no category a schema gives it.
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
// order asked. Throws `ValidationError` for none, for a target that is not one, for an event type
// that marks no personal field `redact` reaches, and for a field it does not mark `personal`. The
// fields of a retired type are checked against the stored event, by `checkReachable`.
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
    const reach = redactionReach({ aggregates, processes, aggregateType, type });
    if (reach === null || reach.marks?.fields.length === 0) {
      throw invalid(path, `cannot reach ${aggregateType}.${type}: it marks no field personal`);
    }
    const unmarked = fields.find((field) => reach.marks?.fields.includes(field) === false);
    if (unmarked !== undefined) {
      throw invalid(
        [...path, "fields"],
        `cannot reach "${unmarked}" of ${aggregateType}.${type}: it is not marked personal`,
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
