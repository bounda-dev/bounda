import type { Storage } from "../adapter/adapter.ts";
import type { Clock } from "../contracts/clock.ts";
import type { EventMetadata } from "../contracts/metadata.ts";

/**
 * One event of history `createTestApp` writes before the app boots, as an older version of the
 * code stored it.
 */
export interface SeededEvent {
  readonly aggregateType: string;
  readonly aggregateId: string;
  /**
   * The event's type as stored, `OrderPaid`: the name it had when it was written, which a module
   * may since have renamed or dropped.
   */
  readonly type: string;
  /**
   * The payload as it was stored, in the shape of `schemaVersion`.
   */
  readonly payload: unknown;
  /**
   * The schema version the payload is written in. Defaults to 1. A version above what the code reads
   * makes `createTestApp` refuse to boot, as it would for an event newer code wrote.
   */
  readonly schemaVersion?: number;
  /**
   * When the event was stored. Defaults to the test clock's start.
   */
  readonly timestamp?: Date;
  /**
   * The rest of the event's metadata, `actor` among it; the ids default to the event's own and
   * the depth to 0.
   */
  readonly metadata?: Partial<Omit<EventMetadata, "schemaVersion">>;
}

export interface SeedEventsArgs {
  readonly storage: Storage;
  readonly events: readonly SeededEvent[];
  readonly clock: Clock;
}

export interface SeedEventsFunction {
  (args: SeedEventsArgs): Promise<void>;
}

// Written below upcasting and personal data, straight into the event store the app reads, one
// stream version after the other in the order given, so a stream the storage already holds goes on.
// Ids come from a sequence of their own, so seeding never shifts the ids the app hands out; it
// goes on from the store's last position and a seed's number never exceeds its own position, so
// seeds appended on a later boot over the same storage never repeat an id.
export const seedEvents: SeedEventsFunction = async ({ storage, events, clock }) => {
  let number = await storage.eventStore.lastPosition();
  const versions = new Map<string, number>();
  for (const seeded of events) {
    const { aggregateType, aggregateId } = seeded;
    const stream = JSON.stringify([aggregateType, aggregateId]);
    const known =
      versions.get(stream) ??
      (await storage.eventStore.load({ aggregateType, aggregateId })).version;
    number += 1;
    const id = `seed-${number}`;
    const { version } = await storage.eventStore.append({
      aggregateType,
      aggregateId,
      expectedVersion: known,
      events: [
        {
          id,
          aggregateType,
          aggregateId,
          version: known + 1,
          type: seeded.type,
          payload: seeded.payload,
          timestamp: (seeded.timestamp ?? clock.now()).toISOString(),
          metadata: {
            ...seeded.metadata,
            correlationId: seeded.metadata?.correlationId ?? id,
            causationId: seeded.metadata?.causationId ?? id,
            depth: seeded.metadata?.depth ?? 0,
            system: seeded.metadata?.system ?? false,
            schemaVersion: seeded.schemaVersion ?? 1,
          },
          person: null,
        },
      ],
    });
    versions.set(stream, version);
  }
};
