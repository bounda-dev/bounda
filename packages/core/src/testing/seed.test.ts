import { describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import type { Table } from "../adapter/storage/table.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { silentLogger } from "../contracts/logger.ts";
import { orderAggregateEntry } from "../kernel/test-support.ts";
import { memory } from "../memory/index.ts";
import type { Registry } from "../modules/registry.ts";
import type { FieldsArgs } from "../modules/view.ts";
import { createTestApp } from "./index.ts";

interface OrderRow {
  readonly orderId: string;
  readonly total: number;
}

interface Seen {
  readonly payload: unknown;
  readonly context: unknown;
}

const ports = { order: { notifier: "silent" } } as const;

// The order app after `OrderPlaced` moved from `{ amount }` to `{ total }`.
const appWith = (seen: Seen[]): Registry => {
  const order = orderAggregateEntry();
  return {
    aggregates: {
      order: {
        ...order,
        upcasts: {
          orderPlaced: {
            upcasts: [
              (payload: { amount: number }, context: unknown) => {
                seen.push({ payload, context });
                return { total: payload.amount };
              },
            ],
          },
        },
      },
    },
    readModels: {
      orders: {
        view: {
          fields: ({ f }: FieldsArgs) => ({
            orderId: f.string().primaryKey().notPersonal(),
            total: f.number().notPersonal(),
          }),
        },
        projections: {
          order: {
            orderPlaced: {
              project: async ({ event, table }: { event: StoredEvent; table: Table<OrderRow> }) => {
                await table.upsert({
                  orderId: event.aggregateId,
                  total: (event.payload as { total: number }).total,
                });
              },
            },
          },
        },
        queries: {},
      },
    },
  } as unknown as Registry;
};

const rowsOf = async (adapter: ReturnType<typeof memory>): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({ name: "orders", fields: {}, logger: silentLogger })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

describe("createTestApp events", () => {
  it("reads seeded old history through the upcaster, in a command and in a projection", async () => {
    const seen: Seen[] = [];
    const adapter = memory();
    const { app } = await createTestApp({
      registry: appWith(seen),
      adapter,
      ports,
      events: [
        {
          aggregateType: "order",
          aggregateId: "o-1",
          type: "OrderPlaced",
          payload: { amount: 7 },
        },
      ],
    });
    // Only a placed order can be paid: the state folded from the upcast event says it is.
    await expect(
      app.commands.payOrder?.({ orderId: "o-1", method: "card" }),
    ).resolves.toMatchObject({
      version: 2,
    });
    await app.runUntilIdle();
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-1", total: 7 }]);
    expect(seen.map(({ payload }) => payload)).toContainEqual({ amount: 7 });
    await app.stop();
  });

  it("hands the upcaster the seeded aggregate id, timestamp and stream version", async () => {
    const seen: Seen[] = [];
    const { app } = await createTestApp({
      registry: appWith(seen),
      ports,
      events: [
        {
          aggregateType: "order",
          aggregateId: "o-1",
          type: "OrderPlaced",
          payload: { amount: 1 },
          timestamp: new Date("2025-03-04T05:06:07.000Z"),
        },
      ],
    });
    await app.runUntilIdle();
    expect(seen[0]?.context).toEqual({
      aggregateId: "o-1",
      timestamp: "2025-03-04T05:06:07.000Z",
      version: 1,
    });
    await app.stop();
  });

  it("numbers the versions of each stream from one, whatever the order of the seeds", async () => {
    const seen: Seen[] = [];
    const placed = (aggregateId: string, amount: number) => ({
      aggregateType: "order",
      aggregateId,
      type: "OrderPlaced",
      payload: { amount },
    });
    const adapter = memory();
    const { app } = await createTestApp({
      registry: appWith(seen),
      adapter,
      ports,
      events: [
        placed("o-1", 1),
        placed("o-2", 2),
        { aggregateType: "order", aggregateId: "o-1", type: "OrderArchived", payload: {} },
        { aggregateType: "order", aggregateId: "o-2", type: "OrderArchived", payload: {} },
      ],
    });
    const stored = await (await adapter.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 10,
    });
    expect(stored.map(({ aggregateId, version }) => [aggregateId, version])).toEqual([
      ["o-1", 1],
      ["o-2", 1],
      ["o-1", 2],
      ["o-2", 2],
    ]);
    await app.stop();
  });

  it("goes on from the version a stream of the adapter already holds", async () => {
    const seen: Seen[] = [];
    const adapter = memory();
    const seed = {
      aggregateType: "order",
      aggregateId: "o-1",
      type: "OrderPlaced",
      payload: { amount: 1 },
    };
    const first = await createTestApp({ registry: appWith(seen), adapter, ports, events: [seed] });
    await first.app.stop();
    const second = await createTestApp({
      registry: appWith(seen),
      adapter,
      ports,
      events: [{ ...seed, type: "OrderArchived", payload: {} }],
    });
    const stored = await (await adapter.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 10,
    });
    expect(stored.map(({ version }) => version)).toEqual([1, 2]);
    await second.app.stop();
  });

  it("refuses to boot on a seed in a schema version above the one the code reads", async () => {
    const start = createTestApp({
      registry: appWith([]),
      ports,
      events: [
        {
          aggregateType: "order",
          aggregateId: "o-1",
          type: "OrderPlaced",
          payload: { total: 1 },
          schemaVersion: 3,
        },
      ],
    });
    await expect(start).rejects.toBeInstanceOf(ConfigurationError);
    await expect(start).rejects.toThrow("order.OrderPlaced was written in schema version 3");
  });

  it("gives seeds ids of their own and leaves the app's to start at id-1", async () => {
    const adapter = memory();
    const { app, ids } = await createTestApp({
      registry: appWith([]),
      adapter,
      ports,
      events: [
        { aggregateType: "order", aggregateId: "o-1", type: "OrderPlaced", payload: { amount: 1 } },
        { aggregateType: "order", aggregateId: "o-2", type: "OrderPlaced", payload: { amount: 2 } },
      ],
    });
    const stored = await (await adapter.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 10,
    });
    expect(stored.map(({ id }) => id)).toEqual(["seed-1", "seed-2"]);
    expect(ids.next()).toBe("id-1");
    await app.stop();
  });

  it("numbers the seeds of a later app from what the adapter already holds", async () => {
    const adapter = memory();
    const placed = (aggregateId: string) => ({
      aggregateType: "order",
      aggregateId,
      type: "OrderPlaced",
      payload: { amount: 1 },
    });
    const first = await createTestApp({
      registry: appWith([]),
      adapter,
      ports,
      events: [placed("o-1")],
    });
    await first.app.stop();
    const second = await createTestApp({
      registry: appWith([]),
      adapter,
      ports,
      events: [placed("o-2")],
    });
    const stored = await (await adapter.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 10,
    });
    expect(stored.map(({ id, aggregateId }) => [id, aggregateId])).toEqual([
      ["seed-1", "o-1"],
      ["seed-2", "o-2"],
    ]);
    await second.app.stop();
  });

  it("defaults each metadata key on its own", async () => {
    const adapter = memory();
    const { app } = await createTestApp({
      registry: appWith([]),
      adapter,
      ports,
      events: [
        {
          aggregateType: "order",
          aggregateId: "o-1",
          type: "OrderPlaced",
          payload: { amount: 1 },
          metadata: { correlationId: "c-9" },
        },
      ],
    });
    const [event] = await (await adapter.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 10,
    });
    expect(event?.metadata).toMatchObject({
      correlationId: "c-9",
      causationId: "seed-1",
      depth: 0,
      system: false,
      schemaVersion: 1,
    });
    await app.stop();
  });

  it("seeds the storage the app opens through its encrypted file", async () => {
    const opened = memory();
    const adapter: Adapter = {
      ...memory(),
      encryptedFile: { database: "app.db", open: async () => opened },
    };
    const { app } = await createTestApp({
      registry: appWith([]),
      adapter,
      ports,
      events: [
        {
          aggregateType: "order",
          aggregateId: "o-1",
          type: "OrderPlaced",
          payload: { amount: 1 },
        },
      ],
    });
    const stored = await (await opened.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 10,
    });
    expect(stored.map(({ id }) => id)).toEqual(["seed-1"]);
    await expect(
      app.commands.payOrder?.({ orderId: "o-1", method: "card" }),
    ).resolves.toMatchObject({ version: 2 });
    await app.stop();
  });
});
