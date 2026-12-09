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
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { type ParkedEvent, PROCESS_EVENTS, processOfStream } from "../process/lifecycle.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import type { AggregatesRuntime } from "./runtime.ts";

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
    aggregateType,
    typeOfStored({ aggregates, aggregateType, type: qualified.slice(dot + 1) }),
  );
};

export interface DispatchUnderCurrentNamesFunction {
  <Dispatch extends DispatchResult>(
    aggregates: Pick<AggregatesRuntime, "byName">,
    dispatch: Dispatch,
  ): Dispatch;
}

// A dispatch's result with the types of its events under their current names: one remembered, or
// kept by a host, from before a rename names them as they were stored.
export const dispatchUnderCurrentNames: DispatchUnderCurrentNamesFunction = (
  aggregates,
  dispatch,
) => {
  if (dispatch.scheduled) return dispatch;
  const { aggregateType } = dispatch;
  const eventTypes = dispatch.eventTypes.map((type) =>
    typeOfStored({ aggregates, aggregateType, type }),
  );
  return eventTypes.every((type, index) => type === dispatch.eventTypes[index])
    ? dispatch
    : { ...dispatch, eventTypes };
};

export interface OutcomeUnderCurrentNamesFunction {
  (aggregates: Pick<AggregatesRuntime, "byName">, outcome: DispatchOutcome): DispatchOutcome;
}

// A remembered answer's outcome as it is handed out: a dispatch's events under their current names,
// a rejection as it is.
export const outcomeUnderCurrentNames: OutcomeUnderCurrentNamesFunction = (aggregates, outcome) =>
  "rejected" in outcome ? outcome : dispatchUnderCurrentNames(aggregates, outcome);

export interface LetterUnderCurrentNameFunction {
  <Letter extends Pick<StoredDeadLetter, "kind" | "handler" | "aggregateType" | "eventType">>(
    aggregates: Pick<AggregatesRuntime, "byName" | "commandLineage">,
    letter: Letter,
  ): Letter;
}

// A dead letter as it is handed out: a policy's or a process's names its event under the current
// name, as the event reads, and a scheduled command's names its command so, while its row keeps the
// name it was written with, which its payload's schema version goes with. One filed when no
// command took its name names its aggregate, if one does now. A recipient's names an event of the
// runtime's.
export const letterUnderCurrentName: LetterUnderCurrentNameFunction = (aggregates, letter) => {
  if (letter.kind === "scheduled") {
    const of = aggregates.commandLineage.get(letter.eventType);
    if (of === undefined || (of.command.type === letter.eventType && letter.aggregateType !== "")) {
      return letter;
    }
    return {
      ...letter,
      handler: of.command.type,
      eventType: of.command.type,
      aggregateType: letter.aggregateType === "" ? of.aggregate.name : letter.aggregateType,
    };
  }
  if (letter.kind !== "policy" && letter.kind !== "process") return letter;
  return {
    ...letter,
    eventType: typeOfStored({
      aggregates,
      aggregateType: letter.aggregateType,
      type: letter.eventType,
    }),
  };
};

export interface FailureUnderCurrentNameArgs {
  // The store as written: the event at a failure's position tells its aggregate.
  readonly eventStore: Pick<EventStore, "readAll">;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface FailureUnderCurrentNameFunction {
  (
    args: FailureUnderCurrentNameArgs,
  ): <Failure extends Pick<StoredSubscriberFailure, "position" | "eventId" | "eventType">>(
    failure: Failure,
  ) => Promise<Failure>;
}

// Names the event of a subscriber failure as it reads now, as `letterUnderCurrentName` does a
// letter's. The failure keeps no aggregate, so only one naming a former name of some aggregate
// reads the event at its position for it; one whose event is no longer there, or cannot be read,
// keeps its name.
export const failureUnderCurrentName: FailureUnderCurrentNameFunction = ({
  eventStore,
  aggregates,
}) => {
  const former = new Set(
    Object.values(aggregates.byName).flatMap((aggregate) =>
      [...aggregate.lineage].flatMap(([name, of]) => (name === of.type ? [] : [name])),
    ),
  );
  return async (failure) => {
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

// The payload of one of the runtime's events with the types of the app it copied read as their
// current names, as every event is: a `ProcessEventParked`'s and a `ProcessHandled`'s, and the
// commands a `ScheduledCommandFailed` and a `PersonalDataForgotten` name. The same payload, by
// identity, when it names none under a former name. A `PersonalDataRedacted`'s are handed out by
// `handedOutPayload`.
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
    return current === parked.eventType ? payload : { ...parked, eventType: current };
  }
  if (type === PROCESS_EVENTS.handled) {
    const handled = payload as { readonly eventType?: unknown };
    if (typeof handled.eventType !== "string") return payload;
    const current = handledTypeOf(process, handled.eventType, args);
    return current === handled.eventType ? payload : { ...handled, eventType: current };
  }
  return payload;
};
