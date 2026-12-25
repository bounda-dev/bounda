import type { Storage } from "../../adapter/adapter.ts";
import { SchemaAheadError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { sealError } from "../personal-data/errors.ts";
import { openedUnder } from "../personal-data/event-store.ts";
import { personOfEventNow } from "../personal-data/fresh-marks.ts";
import { failurePlaces } from "../personal-data/places.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";

export interface RecordLastFailureArgs {
  readonly subscriber: string;
  /**
   * The event the subscriber failed on, as it was handed out.
   */
  readonly event: StoredEvent;
  readonly error: unknown;
  readonly at: Date;
}

/**
 * What the dispatcher keeps of the failures it meets: each subscriber's last one, its text sealed
 * under the person the event names and everyone else the delivery read data of, which no log or
 * span carries without `runtime.telemetry.errorText: "include"`.
 */
export interface LastFailures {
  /**
   * Never rejects: a store that fails is logged, and the delivery goes on as it would.
   */
  record(args: RecordLastFailureArgs): Promise<void>;
  /**
   * Never rejects, as `record`.
   */
  resolve(subscriber: string, at: Date): Promise<void>;
}

// How many times a failure is sealed and filed again while the sets it is sealed by keep moving
// under it, before it is logged as not recorded instead of holding the dispatcher.
export const FILE_ATTEMPTS = 5;

export interface CreateLastFailuresArgs {
  /**
   * Where failures are kept, and the sets of marks a retired type's event names its person by are
   * read, each time.
   */
  readonly storage: Pick<Storage, "eventStore" | "subscriberFailures" | "transact">;
  readonly aggregates: AggregatesRuntime;
  readonly keys: PersonalKeys;
  readonly logger: Logger;
}

export interface CreateLastFailuresFunction {
  (args: CreateLastFailuresArgs): LastFailures;
}

export const createLastFailures: CreateLastFailuresFunction = ({
  storage,
  aggregates,
  keys,
  logger,
}) => {
  // Whom the marks name, as a dead letter's: an event whose marked fields hold nothing, or
  // nothing any more, names nobody, and a person without a key would seal the text for good.
  // An event newer code wrote is named by marks this code does not know, so by its writer.
  const personOf = (
    event: StoredEvent,
    error: unknown,
    eventStore: Storage["eventStore"],
  ): Promise<string | null> =>
    error instanceof SchemaAheadError
      ? Promise.resolve(event.person)
      : personOfEventNow({ eventStore, aggregates, event });
  // The text is sealed for whom the sets the store holds name, read before it; the transaction that
  // files it runs one at a time with the one a walk records its sets sealed in, so it reads them
  // again, and a failure whose person they no longer name is sealed again.
  const file = async ({ subscriber, event, error, at }: RecordLastFailureArgs): Promise<void> => {
    for (let attempt = 1; attempt <= FILE_ATTEMPTS; attempt += 1) {
      const person = await personOf(event, error, storage.eventStore);
      const sealed = await sealError({
        error,
        person,
        keys,
        read: openedUnder(event),
        places: failurePlaces({ subscriber, eventId: event.id, person }),
      });
      const filed = await storage.transact(async (transaction) => {
        if ((await personOf(event, error, transaction.eventStore)) !== person) return false;
        await transaction.subscriberFailures.record({
          subscriber,
          position: event.position,
          eventId: event.id,
          eventType: event.type,
          person,
          ...sealed,
          failedAt: at.toISOString(),
        });
        return true;
      });
      if (filed) return;
    }
    throw new Error(
      `whom the event ${event.id} names moved each of the ${FILE_ATTEMPTS} times its failure was filed`,
    );
  };
  return {
    record: async (args) => {
      try {
        await file(args);
      } catch (recordError) {
        logger.error("subscriber failure could not be recorded", {
          subscriber: args.subscriber,
          error: recordError,
        });
      }
    },
    resolve: async (subscriber, at) => {
      try {
        await storage.subscriberFailures.resolve(subscriber, at);
      } catch (error) {
        logger.error("subscriber failure could not be marked resolved", { subscriber, error });
      }
    },
  };
};
