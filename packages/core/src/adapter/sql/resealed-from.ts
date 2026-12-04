import type { StoredEvent } from "../../contracts/event.ts";
import { sameValueText } from "../../kernel/shared/value-search.ts";
import type { ResealedEvent } from "../storage/event-store.ts";

export interface HoldsResealedFromFunction {
  (event: Pick<StoredEvent, "payload" | "metadata">, resealed: ResealedEvent): boolean;
}

/**
 * Whether an event, as the store reads it, still holds what a reseal of it was rewritten from: the
 * same payload, keys in any order alike, in the same schema version. Always for a reseal without
 * `from`. What every `EventStore.reseal` checks an event against before it writes it.
 */
export const holdsResealedFrom: HoldsResealedFromFunction = (event, { from }) =>
  from === undefined ||
  (event.metadata.schemaVersion === from.schemaVersion &&
    sameValueText(event.payload) === sameValueText(from.payload));
