import type { StoredEvent } from "../contracts/event.ts";

/**
 * What an upcast may know about the stored event it is upgrading, besides its payload: where the
 * event sits and when it was recorded. Read-only, and it carries no metadata.
 */
export interface UpcastContext {
  readonly aggregateId: StoredEvent["aggregateId"];
  readonly timestamp: StoredEvent["timestamp"];
  /**
   * The event's position in its stream, not its `schemaVersion`.
   */
  readonly version: StoredEvent["version"];
}

/**
 * One step of an event's schema history: turns the payload as version `n` stored it into the
 * payload of version `n + 1`, given the context of the stored event. Pure and synchronous; a step
 * that needs no context may declare only the payload.
 */
export type Upcast<From, To> = (payload: From, context: UpcastContext) => To;

/**
 * The `upcasts` export of `<event>.upcast.ts`: one function per schema version the event has had,
 * oldest first, the last one producing the payload the event has today. An event with `n`
 * upcasts is written with `schemaVersion` `n + 1`, and a stored event with version `v` is passed
 * through the upcasts from index `v - 1` on when it is read.
 *
 * Only the last step is checked against the current payload type: TypeScript cannot follow the
 * chain, so each step's input is what the step before returns and nothing more.
 */
export type Upcasts<Final> = readonly [...Upcast<never, unknown>[], Upcast<never, Final>];

export interface UpcastsModule {
  readonly upcasts: Upcasts<unknown>;
}
