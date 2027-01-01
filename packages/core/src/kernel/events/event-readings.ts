import type { StoredEvent } from "../../contracts/event.ts";
import { storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { unreadOf } from "../aggregate/unread.ts";
import type { AppStorage } from "./app-event-store.ts";

export interface EventReading {
  // The event to give the next run.
  next(): Promise<StoredEvent>;
  // The event the last run was given, or the first would be: what its failure is about.
  last(): StoredEvent;
}

export interface EventReadingsFunction {
  (args: {
    readonly aggregates: Pick<AggregatesRuntime, "byName">;
    readonly storage: { readonly eventStore: Pick<AppStorage["eventStore"], "readOne"> };
    readonly event: StoredEvent;
  }): EventReading;
}

// The event for each run of a reaction to it: as given for the first, and read anew for each run
// again, which may follow one refused because a key the event opened under is gone. It would be
// refused every time with the event as it was.
export const eventReadings: EventReadingsFunction = ({ aggregates, storage, event }) => {
  let ran = false;
  let last = event;
  return {
    next: async () => {
      if (ran && unreadOf(event) === undefined) {
        const again = await storage.eventStore.readOne({
          eventId: event.id,
          aggregateType: storedAggregateType(aggregates, event.aggregateType),
          aggregateId: event.aggregateId,
        });
        last = again ?? event;
      }
      ran = true;
      return last;
    },
    last: () => last,
  };
};
