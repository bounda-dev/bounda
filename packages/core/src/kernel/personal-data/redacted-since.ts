import type { EventStore } from "../../adapter/storage/event-store.ts";
import { type StoredEvent, streamId } from "../../contracts/event.ts";
import { askingStored, unreadOf } from "../aggregate/unread.ts";
import { redactedSince } from "./event-store.ts";
import { RedactedSinceReadError } from "./redacted-states.ts";

export interface RefuseRedactedSinceFunction {
  (args: {
    readonly eventStore: Pick<EventStore, "readOne">;
    readonly given: readonly {
      readonly event: StoredEvent;
      readonly stream: { readonly aggregateType: string; readonly aggregateId: string };
    }[];
  }): Promise<void>;
}

// A redaction seals a field in place and leaves the person's keys, so nothing but the event as it is
// stored tells.
export const refuseRedactedSince: RefuseRedactedSinceFunction = async ({ eventStore, given }) => {
  for (const { event, stream } of given) {
    // No handler is given one this code could not read: the run fails on that, as it would.
    if (unreadOf(event) !== undefined) continue;
    const stored = await eventStore.readOne(askingStored({ ...stream, eventId: event.id }));
    if (stored !== null && redactedSince(event, stored)) {
      const what = `A field of event ${event.id} of ${streamId(event)}`;
      throw new RedactedSinceReadError(event, event.version, what);
    }
  }
};
