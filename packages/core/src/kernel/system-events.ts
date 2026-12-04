import type { EventStore } from "../adapter/storage/event-store.ts";
import type { PersonalKeyStore } from "../adapter/storage/personal-key-store.ts";
import type { Clock } from "../contracts/clock.ts";
import type { StoredEvent } from "../contracts/event.ts";
import type { IdGenerator } from "../contracts/ids.ts";
import type { CausationContext } from "../contracts/metadata.ts";
import {
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  RUNTIME_SCHEMA_VERSION,
  SCHEDULED_COMMAND_FAILED_EVENT,
  TENANT_FORGOTTEN_EVENT,
} from "../modules/bounda-events.ts";
import { categoriesNamedBy } from "./personal-data/named-categories.ts";
import type { ErrorIdentity } from "./shared/retry.ts";

// Every event `appendSystemEvent` writes: those of the `bounda` aggregate, and
// `ScheduledCommandFailed`, on the stream of the scheduled command's aggregate. What the store
// holds of the runtime beyond them, or past `RUNTIME_SCHEMA_VERSION`, newer Bounda wrote.
export const RUNTIME_EVENT_TYPES = [
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  TENANT_FORGOTTEN_EVENT,
  SCHEDULED_COMMAND_FAILED_EVENT,
] as const;

export type RuntimeEventType = (typeof RUNTIME_EVENT_TYPES)[number];

/**
 * Names the error without its text, which may quote personal data: that stays with the dead
 * letter, sealed.
 */
export interface ScheduledCommandFailedPayload extends ErrorIdentity {
  readonly commandType: string;
  readonly attempts: number;
}

export interface AppendSystemEventArgs {
  readonly eventStore: EventStore;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly type: RuntimeEventType;
  readonly payload: unknown;
  readonly context: CausationContext;
  /**
   * The person the event is about, on their own stream.
   */
  readonly person?: string;
  /**
   * The event's id and timestamp when they were set before, as a forgetting's intention sets them;
   * from `ids` and `clock` when omitted.
   */
  readonly identity?: { readonly id: string; readonly timestamp: string };
  /**
   * Where the categories the payload names are recorded first, in the same transaction: the
   * transaction's personal keys, `null` for an event that names none.
   */
  readonly categories: Pick<PersonalKeyStore, "recordCategories"> | null;
}

export interface AppendSystemEventFunction {
  (args: AppendSystemEventArgs): Promise<StoredEvent>;
}

/**
 * System events never change aggregate state, so one is appended at whatever version the stream
 * has reached, read without loading its events. `eventStore` is a unit of work's: a stream that
 * moves meanwhile fails the commit, which runs the unit again.
 */
export const appendSystemEvent: AppendSystemEventFunction = async ({
  eventStore,
  ids,
  clock,
  aggregateType,
  aggregateId,
  type,
  payload,
  context,
  person = null,
  identity,
  categories,
}) => {
  await categories?.recordCategories(categoriesNamedBy(payload));
  const { version } = await eventStore.load({
    aggregateType,
    aggregateId,
    fromVersion: Number.MAX_SAFE_INTEGER,
  });
  const appended = await eventStore.append({
    aggregateType,
    aggregateId,
    expectedVersion: version,
    events: [
      {
        id: identity?.id ?? ids.next(),
        aggregateType,
        aggregateId,
        version: version + 1,
        type,
        payload,
        timestamp: identity?.timestamp ?? clock.now().toISOString(),
        metadata: { ...context, schemaVersion: RUNTIME_SCHEMA_VERSION, system: true },
        person,
      },
    ],
  });
  return appended.events[0] as StoredEvent;
};
