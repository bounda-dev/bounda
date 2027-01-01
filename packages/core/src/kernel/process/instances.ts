import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ConcurrencyError, NotFoundError } from "../../contracts/errors.ts";
import { type StoredEvent, streamId } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import { RUNTIME_SCHEMA_VERSION } from "../../modules/bounda-events.ts";
import { keepingUnread, unreadOf } from "../aggregate/unread.ts";
import { hidingRetained } from "../personal-data/event-store.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { ProcessRuntime } from "./build-processes.ts";
import { loadedState } from "./handlers.ts";
import {
  foldProcess,
  type LifecycleEntry,
  type ParkedEvent,
  PROCESS_STATE_TYPES,
  type ProcessInstance,
  processAggregateType,
} from "./lifecycle.ts";
import { decided } from "./state-keys.ts";

/**
 * The streams `process:<aggregate>.<process>:<instanceId>`, appended at the version the instance
 * was folded at.
 */
export interface ProcessInstances {
  load(process: ProcessRuntime, instanceId: string): Promise<ProcessInstance>;
  /**
   * Appends after `instance`, which must come from this view's `load`: an instance loaded through
   * another view carries a version this one never fixed, and a stream that moved meanwhile would
   * fail here, as the handler's own failure, instead of at the commit, where the step runs again.
   */
  append(
    process: ProcessRuntime,
    instanceId: string,
    instance: ProcessInstance,
    entries: readonly LifecycleEntry[],
  ): Promise<void>;
  /**
   * Whether `error` is another write to the instance's stream getting there first.
   */
  lostRace(process: ProcessRuntime, instanceId: string, error: unknown): boolean;
  parkedEvent(parked: Omit<ParkedEvent, "eventType">): Promise<StoredEvent>;
}

export interface CreateProcessInstancesArgs {
  /**
   * Where the instance streams live: the storage's event store, or a unit of work's view of it.
   */
  readonly eventStore: EventStore;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

export interface CreateProcessInstancesFunction {
  (args: CreateProcessInstancesArgs): ProcessInstances;
}

// An enumerable symbol, so a spread of the instance, as `started` makes, carries it on.
const VIEW: unique symbol = Symbol("bounda.processInstanceView");

interface Viewed extends ProcessInstance {
  readonly [VIEW]?: object;
}

export const createProcessInstances: CreateProcessInstancesFunction = ({
  eventStore,
  ids,
  clock,
}) => {
  // Each instance carries the view that folded it, rather than the view keeping every stream id
  // it ever loaded: the live view lasts as long as the app, and that set would grow with it.
  const view = {};

  const load = async (process: ProcessRuntime, instanceId: string): Promise<ProcessInstance> => {
    const stream = { aggregateType: processAggregateType(process.name), aggregateId: instanceId };
    // What a forgetting kept reads as `null` to a process that declares no basis for it.
    const { events, opened = [] } = await (process.restricted === null
      ? hidingRetained(eventStore)
      : eventStore
    ).load(keepingUnread(stream));
    const folded = foldProcess({
      initialState: process.initialState,
      deadlineFields: process.deadlineFields,
      renamedDeadlines: process.renamedDeadlines,
      events,
    });
    // A state its upcast threw on is refused as one its schema refuses is: the instance is read,
    // and only a step that hands its state on fails. Only the state it carries last counts.
    const carrier = events.findLast(
      (event) => (event.payload as { readonly state?: object }).state !== undefined,
    );
    const unread = carrier === undefined ? undefined : unreadOf(carrier);
    const loaded =
      unread === undefined
        ? loadedState(process, folded.state, instanceId)
        : {
            state: folded.state,
            refused: { error: unread.error, unread: { person: carrier?.person ?? null } },
          };
    const instance: Viewed = {
      ...folded,
      ...loaded,
      // For a step that runs no handler and hands it on as it is.
      state: decided(loaded.state, { carrier: carrier ?? null, event: null }),
      persons: opened,
      carrier: carrier ?? null,
      [VIEW]: view,
    };
    return instance;
  };

  const append = async (
    process: ProcessRuntime,
    instanceId: string,
    instance: ProcessInstance,
    entries: readonly LifecycleEntry[],
  ): Promise<void> => {
    const aggregateType = processAggregateType(process.name);
    if ((instance as Viewed)[VIEW] !== view) {
      throw new Error(
        `Process ${process.name} appended to ${instanceId} without loading it through the same view`,
      );
    }
    await eventStore.append({
      aggregateType,
      aggregateId: instanceId,
      expectedVersion: instance.version,
      persons: instance.persons,
      events: entries.map((entry, index) => ({
        id: entry.id ?? ids.next(),
        aggregateType,
        aggregateId: instanceId,
        version: instance.version + index + 1,
        type: entry.type,
        payload: entry.payload,
        timestamp: clock.now().toISOString(),
        metadata: {
          ...entry.context,
          schemaVersion: PROCESS_STATE_TYPES.has(entry.type)
            ? process.stateVersion
            : RUNTIME_SCHEMA_VERSION,
          system: true,
        },
        person: null,
      })),
    });
  };

  const lostRace = (process: ProcessRuntime, instanceId: string, error: unknown): boolean =>
    error instanceof ConcurrencyError &&
    error.streamId ===
      streamId({ aggregateType: processAggregateType(process.name), aggregateId: instanceId });

  const parkedEvent = async ({
    eventId,
    aggregateType,
    aggregateId,
  }: Omit<ParkedEvent, "eventType">): Promise<StoredEvent> => {
    const event = await eventStore.readOne({ aggregateType, aggregateId, eventId });
    if (event === null) {
      throw runtimeText(
        new NotFoundError(`Parked event ${eventId} of ${aggregateType}:${aggregateId} not found`),
      );
    }
    return event;
  };

  return { load, append, lostRace, parkedEvent };
};
