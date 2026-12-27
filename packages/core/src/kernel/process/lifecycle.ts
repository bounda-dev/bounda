import type { NewDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import { PROCESSING_RESTRICTED } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import type { ProcessStateEventType } from "../../modules/redaction.ts";
import { statePersonOf } from "../personal-data/process-state.ts";
import { actedBy, causedBy } from "../shared/causation.ts";
import type { ProcessRuntime } from "./build-processes.ts";
import { type Deadline, deadlineAt, reachedKey, TIMEOUT_DEADLINE } from "./deadlines.ts";

/**
 * Status of a process instance, derived from its lifecycle events. `abandoned` is a failed
 * instance whose failure's dead letter was discarded: it ends there, as `completed` does.
 */
export type ProcessStatus = "started" | "completed" | "failed" | "timed_out" | "abandoned";

export const PROCESS_EVENTS: {
  readonly started: "ProcessStarted";
  readonly handled: "ProcessHandled";
  readonly deadlineReached: "ProcessDeadlineReached";
  readonly completed: "ProcessCompleted";
  readonly timedOut: "ProcessTimedOut";
  readonly failed: "ProcessFailed";
  readonly eventParked: "ProcessEventParked";
  readonly resumed: "ProcessResumed";
  readonly abandoned: "ProcessAbandoned";
} = {
  started: "ProcessStarted",
  handled: "ProcessHandled",
  deadlineReached: "ProcessDeadlineReached",
  completed: "ProcessCompleted",
  timedOut: "ProcessTimedOut",
  failed: "ProcessFailed",
  eventParked: "ProcessEventParked",
  resumed: "ProcessResumed",
  abandoned: "ProcessAbandoned",
};

/**
 * Where to load an event parked on a failed instance until its failure is retried.
 */
export interface ParkedEvent {
  readonly eventId: string;
  readonly eventType: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
}

/**
 * The stream prefix of process instances: `process:order.orderPayment` for the process
 * `orderPayment` of the aggregate `order`. Qualified by the aggregate, as every other key of a
 * process is, so two aggregates' processes of the same name never share an instance's stream.
 */
export interface ProcessAggregateTypeFunction {
  (processName: string): string;
}

const STREAM_PREFIX = "process:";

export const processAggregateType: ProcessAggregateTypeFunction = (processName) =>
  `${STREAM_PREFIX}${processName}`;

export interface ProcessOfStreamFunction {
  (aggregateType: string): string | null;
}

/**
 * The process whose instances an aggregate type holds, `processAggregateType` read back; `null`
 * for an aggregate's own type, which never has the prefix.
 */
export const processOfStream: ProcessOfStreamFunction = (aggregateType) =>
  aggregateType.startsWith(STREAM_PREFIX) ? aggregateType.slice(STREAM_PREFIX.length) : null;

export interface ProcessInstance {
  readonly exists: boolean;
  readonly status: ProcessStatus;
  /**
   * Parsed with the state schema, or, when it is refused, as stored: for the deadlines and the
   * person it names, never for a handler. `{}` for a process that declares no state.
   */
  readonly state: object;
  /**
   * Why the state is refused, which `carriedState` throws: the `ValidationError` of a state its
   * schema refuses, or what the upcast of a state threw, `unread` then, since `state` keeps a shape
   * older than this code's, with whom the lifecycle event that carries it was stored naming;
   * `null` when the state is read.
   */
  readonly refused: {
    readonly error: unknown;
    readonly unread?: { readonly person: string | null };
  } | null;
  readonly version: number;
  /**
   * The events whose handler already ran; the starting event only if it has a handler of its own.
   */
  readonly handledEventIds: ReadonlySet<string>;
  /**
   * From its `ProcessStarted`; `null` for an instance that does not exist.
   */
  readonly timeoutAt: string | null;
  /**
   * The deadlines the instance has reached, as `reachedKey` writes them: each field comes due once
   * at each moment.
   */
  readonly reached: ReadonlySet<string>;
  /**
   * The correlation id of the event that started the process, carried on by what the runner
   * writes for the instance with no event to point at, such as a resume.
   */
  readonly correlationId: string | null;
  /**
   * What reaching each deadline is caused by, by `reachedKey`: the lifecycle event whose step set
   * the field to that moment, `ProcessStarted` for the timeout. A step that leaves the moment as it
   * was is not its cause.
   */
  readonly deadlineCauses: ReadonlyMap<string, DeadlineCause>;
  /**
   * The events parked while the instance was failed and not handled since, oldest first.
   */
  readonly parked: readonly ParkedEvent[];
  /**
   * The events its `at-timeout` caused that a handler of the process takes and that it has not
   * handled yet: they still reach a `timed_out` instance.
   */
  readonly followUps: ReadonlySet<string>;
  /**
   * What the last `ProcessFailed` failed on: an event, or a deadline at its moment. `null` for an
   * instance that never failed.
   */
  readonly failure: ProcessFailure | null;
  /**
   * Whether a restriction of processing refused a step since the instance last ran, whatever it
   * failed on after: what was parked then goes before any deadline, which was held for the person
   * and not for the process.
   */
  readonly heldByRestriction: boolean;
  /**
   * The people whose personal fields loading the instance opened, each with the key that opened
   * them: what its next lifecycle events depend on, and what a failure of its step read.
   */
  readonly persons: readonly KeyedPerson[];
  /**
   * The lifecycle event that carried `state`, as the store handed it out: what each of its personal
   * fields was opened under. `null` while none carries one.
   */
  readonly carrier: StoredEvent | null;
}

/**
 * An instance as its events say it is, before the store tells whose fields it opened and the
 * schema parses its state.
 */
export type FoldedProcess = Omit<ProcessInstance, "persons" | "refused" | "carrier">;

export interface CarriedStateFunction {
  (instance: Pick<ProcessInstance, "state" | "refused">): object;
}

/**
 * The state a step hands to a handler or writes again. Throws why the state is refused, so such a
 * state fails the step rather than reaching a handler or a new event.
 */
export const carriedState: CarriedStateFunction = ({ state, refused }) => {
  if (refused !== null) throw refused.error;
  return state;
};

export interface InstancePersonOfFunction {
  (
    process: Pick<ProcessRuntime, "personal">,
    instanceId: string,
    instance: Pick<ProcessInstance, "state" | "refused">,
  ): string | null;
}

export interface UnreadStatePersonFunction {
  (
    process: Pick<ProcessRuntime, "personal">,
    instanceId: string,
    stored: string | null,
  ): string | null;
}

// The marks of now name fields of another shape than a state its upcast cannot read: whom it names
// is whom its lifecycle event was stored naming. When that is nobody while the marks of now mark
// personal data, it is the instance, as for a state that holds personal data and names no person,
// so a text that may quote it is never kept in the clear.
export const unreadStatePerson: UnreadStatePersonFunction = (process, instanceId, stored) =>
  stored ?? (process.personal === null ? null : instanceId);

/**
 * Whom the instance's state names, by its `person()` field or its id; `null` for a process whose
 * state marks nobody, or that has not learnt whom yet.
 */
export const instancePersonOf: InstancePersonOfFunction = (process, instanceId, instance) => {
  const unread = instance.refused?.unread;
  if (unread !== undefined) return unreadStatePerson(process, instanceId, unread.person);
  return process.personal === null
    ? null
    : statePersonOf({
        marks: process.personal,
        state: instance.state as Readonly<Record<string, unknown>>,
        instanceId,
      });
};

export interface ProcessFailure {
  readonly eventId?: string;
  readonly deadline?: { readonly field: string; readonly at: string };
  /**
   * The dead letter that records the failure, committed with it.
   */
  readonly letterId?: string;
}

export type DeadlineCause = Omit<CausationContext, "depth">;

export interface FoldProcessArgs {
  readonly initialState: object;
  readonly deadlineFields: readonly string[];
  readonly renamedDeadlines: ReadonlyMap<string, string>;
  readonly events: readonly StoredEvent[];
}

export interface FoldProcessFunction {
  (args: FoldProcessArgs): FoldedProcess;
}

const stateOf = (event: StoredEvent, fallback: object): object => {
  const payload = event.payload as { readonly state?: object };
  return payload.state ?? fallback;
};

const causeOf = (event: StoredEvent): DeadlineCause => {
  const { depth: _depth, ...cause } = causedBy(event);
  return cause;
};

/**
 * A failed instance stays failed until `ProcessResumed`, or ends with `ProcessAbandoned`; a
 * `ProcessHandled` takes its event off the parked ones.
 */
export const foldProcess: FoldProcessFunction = ({
  initialState,
  deadlineFields,
  renamedDeadlines,
  events,
}) => {
  const named = (field: string): string => renamedDeadlines.get(field) ?? field;
  const handled = new Set<string>();
  const reached = new Set<string>();
  const parked = new Map<string, ParkedEvent>();
  const followUps = new Set<string>();
  let failure: ProcessFailure | null = null;
  let heldByRestriction = false;
  let status: ProcessStatus = "started";
  let state = initialState;
  let timeoutAt: string | null = null;
  let correlationId: string | null = null;
  const deadlineCauses = new Map<string, DeadlineCause>();
  const moments = new Map<string, string>();
  const evolve = (event: StoredEvent): void => {
    state = stateOf(event, state);
    for (const field of deadlineFields) {
      const at = deadlineAt(state, field);
      if (at === null) {
        moments.delete(field);
        continue;
      }
      const key = reachedKey({ field, at });
      if (moments.get(field) !== key) {
        moments.set(field, key);
        deadlineCauses.set(key, causeOf(event));
      }
    }
  };
  for (const event of events) {
    switch (event.type) {
      case PROCESS_EVENTS.started: {
        evolve(event);
        timeoutAt = (event.payload as { readonly timeoutAt?: string }).timeoutAt ?? null;
        if (timeoutAt !== null) {
          deadlineCauses.set(
            reachedKey({ field: TIMEOUT_DEADLINE, at: timeoutAt }),
            causeOf(event),
          );
        }
        correlationId = event.metadata.correlationId;
        break;
      }
      case PROCESS_EVENTS.handled: {
        evolve(event);
        const payload = event.payload as { readonly eventId?: string };
        if (payload.eventId !== undefined) {
          handled.add(payload.eventId);
          parked.delete(payload.eventId);
          followUps.delete(payload.eventId);
        }
        break;
      }
      case PROCESS_EVENTS.deadlineReached: {
        evolve(event);
        const { field, at } = event.payload as { readonly field: string; readonly at: string };
        reached.add(reachedKey({ field: named(field), at }));
        break;
      }
      case PROCESS_EVENTS.completed:
        status = "completed";
        break;
      case PROCESS_EVENTS.timedOut: {
        evolve(event);
        status = "timed_out";
        const payload = event.payload as { readonly followUps?: readonly string[] };
        for (const eventId of payload.followUps ?? []) followUps.add(eventId);
        break;
      }
      case PROCESS_EVENTS.failed: {
        status = "failed";
        const payload = event.payload as {
          readonly eventId?: string;
          readonly deadline?: string;
          readonly at?: string;
          readonly letterId?: string;
          readonly errorCode?: string;
        };
        heldByRestriction ||= payload.errorCode === PROCESSING_RESTRICTED;
        failure = {
          ...(payload.eventId === undefined ? {} : { eventId: payload.eventId }),
          ...(payload.letterId === undefined ? {} : { letterId: payload.letterId }),
          ...(payload.deadline === undefined || payload.at === undefined
            ? {}
            : { deadline: { field: named(payload.deadline), at: payload.at } }),
        };
        break;
      }
      case PROCESS_EVENTS.eventParked: {
        const payload = event.payload as ParkedEvent;
        parked.set(payload.eventId, {
          eventId: payload.eventId,
          eventType: payload.eventType,
          aggregateType: payload.aggregateType,
          aggregateId: payload.aggregateId,
        });
        break;
      }
      case PROCESS_EVENTS.resumed:
        if (status === "failed") status = "started";
        heldByRestriction = false;
        break;
      case PROCESS_EVENTS.abandoned:
        if (status === "failed") status = "abandoned";
        break;
      default:
        break;
    }
  }
  return {
    exists: events.length > 0,
    status,
    state,
    version: events.length,
    handledEventIds: handled,
    timeoutAt,
    reached,
    correlationId,
    deadlineCauses,
    parked: [...parked.values()],
    followUps,
    failure,
    heldByRestriction,
  };
};

export interface LifecycleEntry {
  readonly type: string;
  readonly payload: unknown;
  readonly context: CausationContext;
  /**
   * Set when something the event causes must name it before it is written.
   */
  readonly id?: string;
}

export interface InstanceContextFunction {
  (process: ProcessRuntime, instanceId: string, instance: ProcessInstance): CausationContext;
}

/**
 * For what the runner writes on its own for an instance with no event to point at, such as a
 * resume or a failed deadline.
 */
export const instanceContext: InstanceContextFunction = (process, instanceId, instance) => ({
  correlationId: instance.correlationId ?? instanceId,
  causationId: `${processAggregateType(process.identity)}:${instanceId}`,
  depth: 0,
});

export interface DeadlineContextFunction {
  (
    process: ProcessRuntime,
    instanceId: string,
    instance: ProcessInstance,
    due: Deadline,
  ): CausationContext;
}

/**
 * For reaching a deadline: under the correlation and caused by the lifecycle event that set it, as
 * a scheduled command is by what scheduled it. Its depth starts again, so a deadline set again at
 * every step never reaches `maxChainDepth`.
 */
export const deadlineContext: DeadlineContextFunction = (process, instanceId, instance, due) => {
  const cause = instance.deadlineCauses.get(reachedKey(due));
  return cause === undefined
    ? instanceContext(process, instanceId, instance)
    : { ...cause, depth: 0 };
};

export type FailedOn =
  { readonly eventId: string } | { readonly deadline: string; readonly at: string };

/**
 * Builds the lifecycle events the runner writes, in the shapes `foldProcess` reads.
 */
export interface LifecycleEntries {
  started(event: StoredEvent, state: object, timeoutAt: string): LifecycleEntry;
  handled(event: StoredEvent, state: object, actor?: string): LifecycleEntry;
  completed(event: StoredEvent, actor?: string): LifecycleEntry;
  failed(failedOn: FailedOn, letter: NewDeadLetter, context: CausationContext): LifecycleEntry;
  // `aggregateType` is what the runtime keeps the event's aggregate under, its identity.
  parked(event: StoredEvent, aggregateType: string): LifecycleEntry;
  resumed(context: CausationContext): LifecycleEntry;
  abandoned(letterId: string, context: CausationContext): LifecycleEntry;
  deadlineReached(
    due: Deadline,
    state: object,
    context: CausationContext,
    id: string,
  ): LifecycleEntry;
  timedOut(
    state: object,
    context: CausationContext,
    id: string,
    followUps: readonly string[],
  ): LifecycleEntry;
}

// The entries below that carry the state, which a redaction reaches: one added there that does
// goes here too. They are written in the state's schema version, so what the runtime writes beside
// the state cannot change by a version of its own: a change to it takes a type of its own.
export const PROCESS_STATE_EVENTS: readonly ProcessStateEventType[] = [
  PROCESS_EVENTS.started,
  PROCESS_EVENTS.handled,
  PROCESS_EVENTS.deadlineReached,
  PROCESS_EVENTS.timedOut,
];

export const PROCESS_STATE_TYPES: ReadonlySet<string> = new Set(PROCESS_STATE_EVENTS);

export const lifecycleEntries: LifecycleEntries = {
  started: (event, state, timeoutAt) => ({
    type: PROCESS_EVENTS.started,
    payload: { state, eventId: event.id, timeoutAt },
    context: causedBy(event),
  }),
  handled: (event, state, actor) => ({
    type: PROCESS_EVENTS.handled,
    payload: { state, eventId: event.id, eventType: event.type },
    context: { ...causedBy(event), ...actedBy(actor) },
  }),
  completed: (event, actor) => ({
    type: PROCESS_EVENTS.completed,
    payload: { eventId: event.id },
    context: { ...causedBy(event), ...actedBy(actor) },
  }),
  failed: (failedOn, letter, context) => ({
    type: PROCESS_EVENTS.failed,
    payload: {
      ...failedOn,
      errorName: letter.errorName,
      ...(letter.errorCode === undefined ? {} : { errorCode: letter.errorCode }),
      letterId: letter.id,
    },
    context,
  }),
  parked: (event, aggregateType) => ({
    type: PROCESS_EVENTS.eventParked,
    payload: {
      eventId: event.id,
      eventType: event.type,
      aggregateType,
      aggregateId: event.aggregateId,
    } satisfies ParkedEvent,
    context: causedBy(event),
  }),
  resumed: (context) => ({ type: PROCESS_EVENTS.resumed, payload: {}, context }),
  abandoned: (letterId, context) => ({
    type: PROCESS_EVENTS.abandoned,
    payload: { letterId },
    context,
  }),
  deadlineReached: (due, state, context, id) => ({
    type: PROCESS_EVENTS.deadlineReached,
    payload: { field: due.field, at: due.at, state },
    context,
    id,
  }),
  timedOut: (state, context, id, followUps) => ({
    type: PROCESS_EVENTS.timedOut,
    payload: followUps.length === 0 ? { state } : { state, followUps },
    context,
    id,
  }),
};
