import { NotFoundError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { unreadOf } from "../aggregate/unread.ts";
import { openedUnder } from "../personal-data/event-store.ts";
import { forgottenSince } from "../personal-data/reads.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { AppStorage } from "./app-event-store.ts";

export interface EventReading {
  // The event to give the next run.
  next(): Promise<StoredEvent>;
  // The event the last run was given, or the one it would have been: what its failure is about.
  last(): StoredEvent;
}

export interface EventReadingsFunction {
  (args: {
    readonly aggregates: Pick<AggregatesRuntime, "byName">;
    readonly storage: {
      readonly eventStore: Pick<AppStorage["eventStore"], "readOne">;
      readonly personalKeys: Pick<AppStorage["personalKeys"], "listMany">;
    };
    readonly event: StoredEvent;
  }): EventReading;
}

// The event for each run of a reaction to it: as it was read while the keys it opened under hold,
// and read anew once one does not. It may have been read long before its turn came, with the rest
// of its batch, and a person forgotten meanwhile is given to no handler; nor could a run refused
// for that ever pass with the event as it was.
export const eventReadings: EventReadingsFunction = ({ aggregates, storage, event }) => {
  let last = event;
  return {
    next: async () => {
      if (unreadOf(last) !== undefined) return last;
      const forgotten = await forgottenSince({
        keys: storage.personalKeys,
        reads: openedUnder(last),
      });
      if (forgotten === undefined) return last;
      const again = await storage.eventStore.readOne({
        eventId: event.id,
        aggregateType: storedAggregateType(aggregates, event.aggregateType),
        aggregateId: event.aggregateId,
      });
      if (again === null) {
        throw runtimeText(
          new NotFoundError(
            `Event ${event.id} of ${event.aggregateType}:${event.aggregateId} not found`,
          ),
        );
      }
      last = again;
      return last;
    },
    last: () => last,
  };
};
