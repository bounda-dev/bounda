import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import {
  BOUNDA_AGGREGATE,
  type PersonalDataRedactedPayload,
  type RedactedEvent,
} from "../../modules/bounda-events.ts";

const BLOCKED_ROW = "redaction-blocked:";

export interface BlockedRowOfFunction {
  (intentionId: string): string;
}

// The checkpoint a redaction applied in part keeps, at the intention's time, while a target it
// left is one this code can never apply: the database holds its `PersonalDataRedacted`, but not
// what it records whole, so no prune lets the entry go for being held.
export const blockedRowOf: BlockedRowOfFunction = (intentionId) => `${BLOCKED_ROW}${intentionId}`;

export interface BlockedIntentionOfFunction {
  (subscriber: string): string | null;
}

// The intention a checkpoint row is the blocked row of, `null` for any other row.
export const blockedIntentionOf: BlockedIntentionOfFunction = (subscriber) =>
  subscriber.startsWith(BLOCKED_ROW) ? subscriber.slice(BLOCKED_ROW.length) : null;

export interface AppliedParts {
  // The `PersonalDataRedacted` under the intention's own id, its first part, `null` before any.
  readonly held: StoredEvent | null;
  // The ids of the events the parts held redacted.
  readonly covered: ReadonlySet<string>;
  // The id the next part is appended under, the intention's own before any.
  readonly next: string;
}

export interface AppliedPartsArgs {
  readonly eventStore: Pick<EventStore, "readOne">;
  readonly personId: string;
  readonly intentionId: string;
  readonly targets: readonly RedactedEvent[];
}

export interface AppliedPartsFunction {
  (args: AppliedPartsArgs): Promise<AppliedParts>;
}

const partId = (intentionId: string, part: number): string =>
  part === 1 ? intentionId : `${intentionId}:${part}`;

// What the database holds of a redaction applied in parts: the first under the intention's id, each
// later one under the next id after it, for the targets a part before left and code since applied.
// Read only while a target is left that no part read so far covers.
export const appliedParts: AppliedPartsFunction = async ({
  eventStore,
  personId,
  intentionId,
  targets,
}) => {
  const covered = new Set<string>();
  let held: StoredEvent | null = null;
  let part = 1;
  while (part === 1 || targets.some(({ id }) => !covered.has(id))) {
    const read = await eventStore.readOne({
      aggregateType: BOUNDA_AGGREGATE,
      aggregateId: personId,
      eventId: partId(intentionId, part),
    });
    if (read === null) break;
    if (part === 1) held = read;
    for (const { id } of (read.payload as PersonalDataRedactedPayload).events) covered.add(id);
    part += 1;
  }
  return { held, covered, next: partId(intentionId, part) };
};
