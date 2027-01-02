import type { Storage } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import { ConcurrencyError } from "../../contracts/errors.ts";
import { type StreamIdentity, streamId } from "../../contracts/event.ts";
import { BOUNDA_AGGREGATE, PERSONAL_DATA_REDACTED_EVENT } from "../../modules/bounda-events.ts";
import type { AggregateRuntime } from "../aggregate/runtime.ts";

// Thrown for what was read before a redaction of it: the work is done again on what is left.
export class RedactedSinceReadError extends ConcurrencyError {
  constructor(stream: StreamIdentity, version: number, what: string) {
    super({ streamId: streamId(stream), expectedVersion: version, actualVersion: version });
    this.message = `${what} was redacted since it was read`;
  }
}

// Whose data a state folded from events holds, and the head of the store before it was read.
export interface StateRead {
  readonly persons: readonly string[];
  readonly since: number;
}

export interface HeadBeforeFunction {
  (args: {
    readonly aggregate: AggregateRuntime;
    readonly eventStore: Pick<EventStore, "lastPosition">;
  }): Promise<number | null>;
}

// The head to read the aggregate's state after, `null` for one whose events hold nobody's data.
export const headBefore: HeadBeforeFunction = async ({ aggregate, eventStore }) =>
  Object.values(aggregate.events).some(({ personal }) => personal !== null)
    ? eventStore.lastPosition()
    : null;

export interface StateReadOfFunction {
  (since: number | null, persons: readonly { readonly person: string }[]): StateRead | null;
}

export const stateReadOf: StateReadOfFunction = (since, persons) =>
  since === null || persons.length === 0
    ? null
    : { since, persons: [...new Set(persons.map(({ person }) => person))] };

export interface RefuseRedactedStatesFunction {
  (args: {
    readonly eventStore: Pick<EventStore, "lastPosition" | "load">;
    readonly states: readonly StateRead[];
  }): Promise<void>;
}

// A state names none of the events it was folded from, which a snapshot may stand for: what tells
// is the event each redaction leaves in the stream of its person, whatever it redacted of theirs.
export const refuseRedactedStates: RefuseRedactedStatesFunction = async ({
  eventStore,
  states,
}) => {
  if (states.length === 0) return;
  const head = await eventStore.lastPosition();
  const read = new Map<string, number>();
  for (const { persons, since } of states) {
    if (since === head) continue;
    for (const person of persons) read.set(person, Math.min(read.get(person) ?? since, since));
  }
  for (const [person, since] of read) {
    const stream = { aggregateType: BOUNDA_AGGREGATE, aggregateId: person };
    const { events, version } = await eventStore.load(stream);
    const redacted = events.some(
      ({ type, position }) => type === PERSONAL_DATA_REDACTED_EVENT && position > since,
    );
    if (redacted) throw new RedactedSinceReadError(stream, version, `Data of person ${person}`);
  }
};

// Enumerable, so a store that spreads what it passes down keeps it.
const DECIDED_ON: unique symbol = Symbol("bounda.decidedOn");

export interface DecidedOnFunction {
  <Written extends object>(written: Written, state: StateRead | null): Written;
}

// What an append or a snapshot is given, refused as on a stream that moved once what `state` holds
// was redacted since.
export const decidedOn: DecidedOnFunction = (written, state) =>
  state === null ? written : { ...written, [DECIDED_ON]: state };

type Written = Pick<Storage, "eventStore" | "snapshotStore">;

export interface RefusingRedactedFunction {
  (
    stores: Written & {
      /**
       * Opens the transaction of a write that has to be checked; left out inside one.
       */
      readonly transact?: <Result>(
        work: (transaction: Written) => Promise<Result>,
      ) => Promise<Result>;
    },
  ): Written;
}

/**
 * The stores with each append and each snapshot `decidedOn` a state checked in the transaction that
 * writes it. Below what seals them, so no transaction waits for a key.
 */
export const refusingRedacted: RefusingRedactedFunction = ({
  eventStore,
  snapshotStore,
  transact = (work) => work({ eventStore, snapshotStore }),
}) => {
  const checked = async <Args extends object, Result>(
    given: Args & { readonly [DECIDED_ON]?: StateRead },
    write: (stores: Written, args: Args) => Promise<Result>,
  ): Promise<Result> => {
    const state = given[DECIDED_ON];
    if (state === undefined) return write({ eventStore, snapshotStore }, given);
    return transact(async (transaction) => {
      await refuseRedactedStates({ eventStore: transaction.eventStore, states: [state] });
      return write(transaction, given);
    });
  };
  return {
    eventStore: {
      ...eventStore,
      append: (args) => checked(args, (stores, given) => stores.eventStore.append(given)),
    },
    snapshotStore: {
      ...snapshotStore,
      put: (snapshot) => checked(snapshot, (stores, given) => stores.snapshotStore.put(given)),
    },
  };
};
