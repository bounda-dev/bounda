import type { StoredEvent } from "../../contracts/event.ts";
import { storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { unreadOf } from "../aggregate/unread.ts";
import type { ProcessInstances } from "./instances.ts";

export interface EventReadingsFunction {
  (args: {
    readonly aggregates: Pick<AggregatesRuntime, "byName">;
    readonly live: Pick<ProcessInstances, "parkedEvent">;
    readonly event: StoredEvent;
  }): () => Promise<StoredEvent>;
}

// The event for each run of a step on it: as given for the first, and read anew for each run again,
// which may follow one refused because a key the event opened under is gone. It would be refused
// every time with the event as it was.
export const eventReadings: EventReadingsFunction = ({ aggregates, live, event }) => {
  let ran = false;
  return async () => {
    if (!ran || unreadOf(event) !== undefined) {
      ran = true;
      return event;
    }
    return live.parkedEvent({
      eventId: event.id,
      eventType: event.type,
      aggregateType: storedAggregateType(aggregates, event.aggregateType),
      aggregateId: event.aggregateId,
    });
  };
};
