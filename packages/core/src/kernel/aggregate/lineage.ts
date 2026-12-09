import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { DispatchOutcome } from "../../adapter/storage/idempotency-store.ts";
import type { StoredSubscriberFailure } from "../../adapter/storage/subscriber-failure-store.ts";
import type { DispatchResult } from "../../contracts/command.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  type CancelledCommand,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  type RemovedDeadLetter,
  SCHEDULED_COMMAND_FAILED_EVENT,
} from "../../modules/bounda-events.ts";
import type { PoliciesRuntime } from "../policy/build-policies.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import {
  type ParkedEvent,
  PROCESS_EVENTS,
  processAggregateType,
  processOfStream,
} from "../process/lifecycle.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import { subscriberNamed } from "../snapshot/subscriber.ts";
import { aggregateNamed, everyAggregate } from "./build-aggregates.ts";
import type { AggregatesRuntime } from "./runtime.ts";

export interface StoredAggregateTypeFunction {
  (aggregates: Pick<AggregatesRuntime, "byName">, aggregateType: string): string;
}

// What the runtime keeps an aggregate's name under outside its streams, in a dead letter or a
// scheduled run, so a rename leaves it found: the identity of the aggregate any name of its
// lineage names, any other name as it is.
export const storedAggregateType: StoredAggregateTypeFunction = (aggregates, aggregateType) =>
  aggregates.byName[aggregateType]?.identity ?? aggregateType;

export interface StreamNamesNow {
  readonly aggregates: Pick<AggregatesRuntime, "byName"> &
    Partial<Pick<AggregatesRuntime, "retiredAggregates">>;
  readonly processes?: Pick<ProcessesRuntime, "byName"> | undefined;
}

export interface CurrentAggregateTypeFunction {
  (names: StreamNamesNow, aggregateType: string): string;
}

// The name a copied aggregate or process stream name is handed out by now, whichever name of its
// lineage it was copied under: the current one, a retired aggregate's own; any other as it is. A
// process's names its aggregate so, and its key as named when `processes` does not run it.
export const currentAggregateType: CurrentAggregateTypeFunction = (
  { aggregates, processes },
  aggregateType,
) => {
  const process = processOfStream(aggregateType);
  if (process === null) return aggregateNamed(aggregates, aggregateType)?.name ?? aggregateType;
  const runtime = processes?.byName[process];
  if (runtime !== undefined) return processAggregateType(runtime.name);
  const dot = process.indexOf(".");
  const owner = dot < 0 ? undefined : aggregateNamed(aggregates, process.slice(0, dot))?.name;
  return owner === undefined
    ? aggregateType
    : processAggregateType(`${owner}${process.slice(dot)}`);
};

export interface TypeOfStoredArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly aggregateType: string;
  readonly type: string;
}

export interface TypeOfStoredFunction {
  (args: TypeOfStoredArgs): string;
}

// The name an event stored as `type` of `aggregateType` is read as now: the event it became under
// a rename, or `type` itself, as for the runtime's own events, a process's, and those of an
// aggregate this code does not know.
export const typeOfStored: TypeOfStoredFunction = ({ aggregates, aggregateType, type }) =>
  aggregates.byName[aggregateType]?.lineage.get(type)?.type ?? type;

// What keys an event stored as `type` of `aggregateType` across renames: its lineage's identity,
// or `type` itself where no event of the aggregate reads it, as `typeOfStored` leaves it.
export const lineageIdentityOf: TypeOfStoredFunction = ({ aggregates, aggregateType, type }) =>
  aggregates.byName[aggregateType]?.lineage.get(type)?.identity ?? type;

export interface CommandTypeOfStoredFunction {
  (aggregates: Pick<AggregatesRuntime, "commandLineage">, type: string): string;
}

// The name a command stored as `type` runs as now: the command it became under a rename, or `type`
// itself, as for the runtime's own commands and one this code does not declare.
export const commandTypeOfStored: CommandTypeOfStoredFunction = (aggregates, type) =>
  aggregates.commandLineage.get(type)?.command.type ?? type;

export interface StoredStreamNameFunction {
  (names: StreamNamesNow, aggregateType: string): string;
}

// The name the store holds a stream under, whichever name of its lineage names it: the identity of
// its aggregate, and of its process for a process's, as a record that code from before a rename
// reads names it. A process the app no longer runs keeps its key as named.
export const storedStreamName: StoredStreamNameFunction = (
  { aggregates, processes },
  aggregateType,
) => {
  const process = processOfStream(aggregateType);
  if (process === null) return aggregateNamed(aggregates, aggregateType)?.identity ?? aggregateType;
  const runtime = processes?.byName[process];
  if (runtime !== undefined) return processAggregateType(runtime.identity);
  const dot = process.indexOf(".");
  if (dot < 0) return aggregateType;
  const owner = aggregateNamed(aggregates, process.slice(0, dot))?.identity;
  return owner === undefined
    ? aggregateType
    : processAggregateType(`${owner}${process.slice(dot)}`);
};

export interface QualifiedUnderCurrentNameFunction {
  (aggregates: Pick<AggregatesRuntime, "byName">, qualified: string): string;
}

// A qualified event type, `order.OrderCreated`, under its current name, as `typeOfStored` reads
// it: one copied before a rename names it as it was stored.
export const qualifiedUnderCurrentName: QualifiedUnderCurrentNameFunction = (
  aggregates,
  qualified,
) => {
  // An event type never holds a dot; a process's stream may.
  const dot = qualified.lastIndexOf(".");
  if (dot < 0) return qualified;
  const aggregateType = qualified.slice(0, dot);
  return qualifiedEventType(
    currentAggregateType({ aggregates }, aggregateType),
    typeOfStored({ aggregates, aggregateType, type: qualified.slice(dot + 1) }),
  );
};

export interface DispatchUnderCurrentNamesFunction {
  <Dispatch extends DispatchResult>(
    aggregates: Pick<AggregatesRuntime, "byName">,
    dispatch: Dispatch,
  ): Dispatch;
}

// A dispatch's result with its aggregate and the types of its events under their current names:
// one remembered, or kept by a host, from before a rename names them as they were stored.
export const dispatchUnderCurrentNames: DispatchUnderCurrentNamesFunction = (
  aggregates,
  dispatch,
) => {
  const { aggregateType } = dispatch;
  const current = currentAggregateType({ aggregates }, aggregateType);
  if (dispatch.scheduled) {
    return current === aggregateType ? dispatch : { ...dispatch, aggregateType: current };
  }
  const eventTypes = dispatch.eventTypes.map((type) =>
    typeOfStored({ aggregates, aggregateType, type }),
  );
  return current === aggregateType &&
    eventTypes.every((type, index) => type === dispatch.eventTypes[index])
    ? dispatch
    : { ...dispatch, aggregateType: current, eventTypes };
};

export interface OutcomeUnderCurrentNamesFunction {
  (aggregates: Pick<AggregatesRuntime, "byName">, outcome: DispatchOutcome): DispatchOutcome;
}

// A remembered answer's outcome as it is handed out: a dispatch as `dispatchUnderCurrentNames` names
// it, a rejection's aggregate under its current name.
export const outcomeUnderCurrentNames: OutcomeUnderCurrentNamesFunction = (aggregates, outcome) => {
  if (!("rejected" in outcome)) return dispatchUnderCurrentNames(aggregates, outcome);
  const aggregateType = currentAggregateType({ aggregates }, outcome.aggregateType);
  return aggregateType === outcome.aggregateType ? outcome : { ...outcome, aggregateType };
};

export interface LetterNames extends StreamNamesNow {
  readonly aggregates: StreamNamesNow["aggregates"] & Pick<AggregatesRuntime, "commandLineage">;
  readonly policies?: Pick<PoliciesRuntime, "byName"> | undefined;
}

export interface LetterUnderCurrentNameFunction {
  <Letter extends Pick<StoredDeadLetter, "kind" | "handler" | "aggregateType" | "eventType">>(
    names: LetterNames,
    letter: Letter,
  ): Letter;
}

// A dead letter as it is handed out: a policy's or a process's names its handler, its aggregate
// and its event under their current names, as the event reads, while its row keeps the identities
// it was written with. A scheduled command's names its aggregate so, and its command too, while its
// row keeps the name the command was written with, which its payload's schema version goes with;
// one filed when no command took its name names the aggregate of the command that takes it now, if
// one does. A recipient's names a port and an event of the runtime's.
export const letterUnderCurrentName: LetterUnderCurrentNameFunction = (names, letter) => {
  if (letter.kind === "recipient") return letter;
  if (letter.kind === "scheduled") {
    const of = names.aggregates.commandLineage.get(letter.eventType);
    const command = of?.command.type ?? letter.eventType;
    const aggregateType =
      letter.aggregateType === ""
        ? (of?.aggregate.name ?? "")
        : currentAggregateType(names, letter.aggregateType);
    return command === letter.eventType && aggregateType === letter.aggregateType
      ? letter
      : { ...letter, handler: command, eventType: command, aggregateType };
  }
  const aggregateType = currentAggregateType(names, letter.aggregateType);
  const reaction =
    letter.kind === "policy"
      ? names.policies?.byName[letter.handler]
      : names.processes?.byName[letter.handler];
  return {
    ...letter,
    handler: reaction?.name ?? letter.handler,
    aggregateType,
    eventType: typeOfStored({
      aggregates: names.aggregates,
      aggregateType: letter.aggregateType,
      type: letter.eventType,
    }),
  };
};

interface DelayedRun {
  readonly policy: string;
  readonly eventType: string;
  readonly aggregateType: string;
}

export interface DelayedRunUnderCurrentNamesFunction {
  <Run extends DelayedRun>(names: StreamNamesNow & Pick<LetterNames, "policies">, run: Run): Run;
}

// A delayed policy run's entry as it is handed out: its policy and its event's aggregate, which it
// keeps by their identities, and its event, under their current names.
export const delayedRunUnderCurrentNames: DelayedRunUnderCurrentNamesFunction = (names, run) => ({
  ...run,
  policy: names.policies?.byName[run.policy]?.name ?? run.policy,
  eventType: typeOfStored({
    aggregates: names.aggregates,
    aggregateType: run.aggregateType,
    type: run.eventType,
  }),
  aggregateType: currentAggregateType(names, run.aggregateType),
});

export interface StoredHandlerFunction {
  (
    names: Pick<LetterNames, "policies" | "processes">,
    kind: StoredDeadLetter["kind"] | undefined,
    handler: string,
  ): string;
}

// What a dead letter's row keeps for a handler named by any name of its lineage: a policy's or a
// process's identity, any other handler as it is. A name both a policy and a process answer to
// needs `kind` to tell them apart.
export const storedHandler: StoredHandlerFunction = ({ policies, processes }, kind, handler) => {
  const policy = kind === undefined || kind === "policy" ? policies?.byName[handler] : undefined;
  const process = kind === undefined || kind === "process" ? processes?.byName[handler] : undefined;
  return policy?.identity ?? process?.identity ?? handler;
};

export interface FailureUnderCurrentNameArgs {
  // The store as written: the event at a failure's position tells its aggregate.
  readonly eventStore: Pick<EventStore, "readAll">;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface FailureUnderCurrentNameFunction {
  (
    args: FailureUnderCurrentNameArgs,
  ): <
    Failure extends Pick<
      StoredSubscriberFailure,
      "subscriber" | "position" | "eventId" | "eventType"
    >,
  >(
    failure: Failure,
  ) => Promise<Failure>;
}

// Names the subscriber of a failure, and its event, as they read now, as `letterUnderCurrentName`
// does a letter's. The failure keeps no aggregate, so only one naming a former name of some
// aggregate reads the event at its position for it; one whose event is no longer there, or cannot
// be read, keeps its name.
export const failureUnderCurrentName: FailureUnderCurrentNameFunction = ({
  eventStore,
  aggregates,
}) => {
  const former = new Set(
    everyAggregate(aggregates).flatMap((aggregate) =>
      [...aggregate.lineage].flatMap(([name, of]) => (name === of.type ? [] : [name])),
    ),
  );
  return async (stored) => {
    const subscriber = subscriberNamed(aggregates, stored.subscriber, "name");
    const failure = subscriber === stored.subscriber ? stored : { ...stored, subscriber };
    if (!former.has(failure.eventType)) return failure;
    // Only a name is at stake: an event that cannot be read, as one newer code wrote, leaves it.
    const [event] = await eventStore
      .readAll({ afterPosition: failure.position - 1, limit: 1 })
      .catch(() => []);
    if (event?.id !== failure.eventId) return failure;
    return {
      ...failure,
      eventType: typeOfStored({
        aggregates,
        aggregateType: event.aggregateType,
        type: failure.eventType,
      }),
    };
  };
};

export interface CurrentNamesArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName" | "commandLineage">;
  // Whose sources tell which aggregate the event a `ProcessHandled` names is of; without them,
  // that name is left as stored.
  readonly processes?: Pick<ProcessesRuntime, "byName"> | undefined;
}

export interface CurrentNamesFunction {
  (event: StoredEvent, args: CurrentNamesArgs): unknown;
}

// A `ProcessHandled` names its event's type but not its aggregate: the one source of the process
// whose lineage reads it as an event the process takes tells, and with none, or two that read it
// apart, it stays as stored.
const handledTypeOf = (
  process: string,
  type: string,
  { aggregates, processes }: CurrentNamesArgs,
): string => {
  const runtime = processes?.byName[process];
  if (runtime === undefined) return type;
  const takes = [...runtime.startedBy, ...runtime.completedBy, ...Object.keys(runtime.handlers)];
  const read = new Set(
    takes.flatMap((qualified) => {
      const dot = qualified.indexOf(".");
      const name = qualified.slice(dot + 1);
      return aggregates.byName[qualified.slice(0, dot)]?.lineage.get(type)?.type === name
        ? [name]
        : [];
    }),
  );
  return read.size === 1 ? ([...read][0] as string) : type;
};

interface CommandsNamed {
  readonly cancelledCommands: readonly CancelledCommand[];
  readonly removedDeadLetters: readonly RemovedDeadLetter[];
}

export interface CommandsUnderCurrentNamesFunction {
  <Payload extends CommandsNamed>(
    aggregates: Pick<AggregatesRuntime, "commandLineage">,
    payload: Payload,
  ): Payload;
}

// The scheduled commands and dead letters a forgetting or a redaction names, under the current
// names of their commands. The same payload, by identity, when it names none under a former name.
export const commandsUnderCurrentNames: CommandsUnderCurrentNamesFunction = (
  aggregates,
  payload,
) => {
  const { cancelledCommands, removedDeadLetters } = payload;
  if (!Array.isArray(cancelledCommands) || !Array.isArray(removedDeadLetters)) return payload;
  const cancelled = cancelledCommands.map((command) => {
    const type = commandTypeOfStored(aggregates, command.type);
    return type === command.type ? command : { ...command, type };
  });
  const removed = removedDeadLetters.map((letter) => {
    const commandType = commandTypeOfStored(aggregates, letter.commandType);
    return commandType === letter.commandType ? letter : { ...letter, commandType };
  });
  return cancelled.every((command, index) => command === cancelledCommands[index]) &&
    removed.every((letter, index) => letter === removedDeadLetters[index])
    ? payload
    : { ...payload, cancelledCommands: cancelled, removedDeadLetters: removed };
};

// The payload of one of the runtime's events with the names of the app it copied read as their
// current names, as every event is: a `ProcessEventParked`'s aggregate and type, a
// `ProcessHandled`'s type, and the commands a `ScheduledCommandFailed` and a `PersonalDataForgotten`
// name. The same payload, by identity, when it names none under a former name. A
// `PersonalDataRedacted`'s targets are handed out by `handedOutPayload`.
export const currentNamesIn: CurrentNamesFunction = (event, args) => {
  const { aggregates } = args;
  const { aggregateType, type, payload } = event;
  if (type === SCHEDULED_COMMAND_FAILED_EVENT) {
    const failed = payload as { readonly commandType?: unknown };
    if (typeof failed.commandType !== "string") return payload;
    const current = commandTypeOfStored(aggregates, failed.commandType);
    return current === failed.commandType ? payload : { ...failed, commandType: current };
  }
  if (aggregateType === BOUNDA_AGGREGATE && type === PERSONAL_DATA_FORGOTTEN_EVENT) {
    return commandsUnderCurrentNames(aggregates, payload as CommandsNamed);
  }
  const process = processOfStream(aggregateType);
  if (process === null) return payload;
  if (type === PROCESS_EVENTS.eventParked) {
    const parked = payload as ParkedEvent;
    const current = typeOfStored({
      aggregates,
      aggregateType: parked.aggregateType,
      type: parked.eventType,
    });
    const named = currentAggregateType({ aggregates }, parked.aggregateType);
    return current === parked.eventType && named === parked.aggregateType
      ? payload
      : { ...parked, eventType: current, aggregateType: named };
  }
  if (type === PROCESS_EVENTS.handled) {
    const handled = payload as { readonly eventType?: unknown };
    if (typeof handled.eventType !== "string") return payload;
    const current = handledTypeOf(process, handled.eventType, args);
    return current === handled.eventType ? payload : { ...handled, eventType: current };
  }
  return payload;
};
