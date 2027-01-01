import type { ReadOneArgs } from "../../adapter/storage/event-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { unreadOf } from "../aggregate/unread.ts";

export interface EventReadingsFunction {
  (args: {
    readonly aggregates: Pick<AggregatesRuntime, "byName">;
    readonly event: StoredEvent;
    readonly read: (of: ReadOneArgs) => Promise<StoredEvent | null>;
  }): () => Promise<StoredEvent>;
}

// The event for each run of a reaction to it: as given for the first, and read anew for each run
// again, which may follow one refused because a key the event opened under is gone. It would be
// refused every time with the event as it was.
export const eventReadings: EventReadingsFunction = ({ aggregates, event, read }) => {
  let ran = false;
  return async () => {
    if (!ran || unreadOf(event) !== undefined) {
      ran = true;
      return event;
    }
    const again = await read({
      eventId: event.id,
      aggregateType: storedAggregateType(aggregates, event.aggregateType),
      aggregateId: event.aggregateId,
    });
    return again ?? event;
  };
};
