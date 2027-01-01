import type { EventStore } from "../../adapter/storage/event-store.ts";
import { ConcurrencyError } from "../../contracts/errors.ts";
import { type StoredEvent, streamId } from "../../contracts/event.ts";
import { keepingUnread } from "../aggregate/unread.ts";
import { openedUnder, redactedIn } from "./event-store.ts";

// Thrown for an event read before a redaction of it: the work is done again on what is left.
export class RedactedSinceReadError extends ConcurrencyError {
  constructor(event: StoredEvent) {
    super({
      streamId: streamId(event),
      expectedVersion: event.version,
      actualVersion: event.version,
    });
    this.message = `A field of event ${event.id} of ${streamId(event)} was redacted since it was read`;
  }
}

export interface RefuseRedactedSinceFunction {
  (args: {
    readonly eventStore: Pick<EventStore, "readOne">;
    readonly given: readonly {
      readonly event: StoredEvent;
      readonly stream: { readonly aggregateType: string; readonly aggregateId: string };
    }[];
  }): Promise<void>;
}

// A redaction seals a field in place and leaves the person's keys, so nothing but the event tells.
// One that opened nothing had nothing left to redact.
export const refuseRedactedSince: RefuseRedactedSinceFunction = async ({ eventStore, given }) => {
  await Promise.all(
    given.map(async ({ event, stream }) => {
      if (openedUnder(event).length === 0) return;
      const now = await eventStore.readOne(keepingUnread({ ...stream, eventId: event.id }));
      if (now === null) return;
      const known = new Set(redactedIn(event));
      if (redactedIn(now).some((field) => !known.has(field)))
        throw new RedactedSinceReadError(event);
    }),
  );
};
