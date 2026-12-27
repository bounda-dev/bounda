import { describe, expect, it } from "vitest";
import type { EventStore, PendingEvent } from "../../adapter/storage/event-store.ts";
import { resolveConfig } from "../../config/schema.ts";
import { memory } from "../../memory/index.ts";
import type { Registry } from "../../modules/registry.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { storedTypesOf } from "../aggregate/stored-types.ts";
import { gdpr } from "../laws/gdpr.ts";
import { choosePorts, defaultPorts, orderAggregateEntry } from "../test-support.ts";
import { withEventGuard } from "./guarded-storage.ts";

const registry = {
  aggregates: { order: orderAggregateEntry() },
  readModels: {},
} satisfies Registry;

const aggregates = buildAggregates({
  registry,
  ports: choosePorts(
    registry,
    resolveConfig({ storage: memory(), ports: defaultPorts(registry) }, [gdpr], null),
  ),
});

const placed = (schemaVersion: number): PendingEvent => ({
  id: `e-${schemaVersion}`,
  aggregateType: "order",
  aggregateId: "o-1",
  version: schemaVersion,
  type: "OrderPlaced",
  payload: { total: 1 },
  timestamp: "2026-01-01T00:00:00.000Z",
  metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion, system: false },
  person: null,
});

const load = (eventStore: EventStore) =>
  eventStore.load({ aggregateType: "order", aggregateId: "o-1" });

describe("withEventGuard", () => {
  it("refuses an event newer code wrote through its event store, every transaction's and the forgotten tenant's, and reads the rest as stored", async () => {
    const raw = await memory().createStorage();
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 0,
      events: [placed(1)],
    });
    const guarded = withEventGuard({ storage: raw, aggregates, stored: storedTypesOf([]) });
    expect((await load(guarded.eventStore)).events).toEqual(
      await raw.eventStore.readAll({ afterPosition: 0, limit: 10 }),
    );
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 1,
      events: [placed(2)],
    });
    const ahead = { code: "SCHEMA_AHEAD", eventId: "e-2" };
    await expect(load(guarded.eventStore)).rejects.toMatchObject(ahead);
    await expect(
      guarded.transact((transaction) => load(transaction.eventStore)),
    ).rejects.toMatchObject(ahead);
    const forgotten = guarded.forgotten();
    await expect(load(forgotten.eventStore)).rejects.toMatchObject(ahead);
    await expect(
      forgotten.transact((transaction) => load(transaction.eventStore)),
    ).rejects.toMatchObject(ahead);
    expect(
      (await guarded.eventStore.readReadable({ afterPosition: 0, limit: 10 })).events,
    ).toHaveLength(1);
  });
});
