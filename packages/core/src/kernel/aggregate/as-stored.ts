import type { StoredEvent } from "../../contracts/event.ts";
import type { UpcastContext } from "../../modules/upcast.ts";

// The event each event a read handed out otherwise was read from, by the event handed out.
const readFrom = new WeakMap<StoredEvent, StoredEvent>();

export interface ReadAsFunction {
  (read: StoredEvent, from: StoredEvent): void;
}

// Notes that a read handed `from` out as `read`, under another name or in another shape.
export const readAs: ReadAsFunction = (read, from) => {
  readFrom.set(read, recordedOf(from));
};

export interface RecordedOfFunction {
  (event: StoredEvent): StoredEvent;
}

// The event as it was read before a read named or shaped it as now: `event` itself for one no read
// changed.
export const recordedOf: RecordedOfFunction = (event) => readFrom.get(event) ?? event;

export interface StoredTypeOfFunction {
  (event: StoredEvent): string;
}

// The type `event` was stored under: a former name when a read handed it out under its current
// one, else its `type`.
export const storedTypeOf: StoredTypeOfFunction = (event) => recordedOf(event).type;

export interface ContextOfFunction {
  (event: StoredEvent): UpcastContext;
}

// An upcast never sees the event's metadata, person or retained data, and cannot change what the
// next one is handed.
export const contextOf: ContextOfFunction = (event) =>
  Object.freeze({
    type: storedTypeOf(event),
    aggregateId: event.aggregateId,
    timestamp: event.timestamp,
    version: event.version,
  });
