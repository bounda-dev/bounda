import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../adapter/storage/table.ts";
import { pendingEvent } from "../adapter/testing/fixtures.ts";
import { ConfigurationError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { silentLogger } from "../contracts/logger.ts";
import { masterKey } from "../kernel/personal-data/master-key.ts";
import { defineTenantKeyStore } from "../kernel/personal-data/tenant-key-source.ts";
import { orderAggregateEntry } from "../kernel/test-support.ts";
import { memory } from "../memory/index.ts";
import { createMemoryTenantKeyStore } from "../memory/tenant-key-store.ts";
import type { Registry } from "../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../modules/view.ts";
import { createTestApp } from "./index.ts";
import { stamped } from "./stamped.ts";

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
  return stamped({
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
  } as unknown as Registry);
};

const rowsOf = async (adapter: ReturnType<typeof memory>): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({
      name: "orders",
      fields: { orderId: fieldBuilder.string().primaryKey(), total: fieldBuilder.number() },
      logger: silentLogger,
    })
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

  it("hands the upcaster the seeded type, aggregate id, timestamp and stream version", async () => {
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
      type: "OrderPlaced",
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
    const adapter = memory();
    const first = await createTestApp({ registry: appWith([]), adapter, ports });
    await first.app.commands.placeOrder?.({ orderId: "o-1", total: 5 });
    await first.app.stop();
    const second = await createTestApp({
      registry: appWith([]),
      adapter,
      ports,
      events: [{ aggregateType: "order", aggregateId: "o-1", type: "OrderArchived", payload: {} }],
    });
    const stored = await (await adapter.createStorage()).eventStore.readAll({
      afterPosition: 0,
      limit: 10,
    });
    expect(stored.map(({ id, type, version }) => [type, version, id.startsWith("seed-")])).toEqual([
      ["OrderPlaced", 1, false],
      ["OrderArchived", 2, true],
    ]);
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

  it("appends none again on a later boot over the file store it seeded", async () => {
    const directory = mkdtempSync(join(tmpdir(), "bounda-seed-"));
    const file = join(directory, "store.db");
    const seeds = [
      { aggregateType: "order", aggregateId: "o-1", type: "OrderPlaced", payload: { amount: 1 } },
      { aggregateType: "order", aggregateId: "o-1", type: "OrderPlaced", payload: { amount: 1 } },
    ];
    // Keys that outlive each app, as the store does.
    const tenantKeys = createMemoryTenantKeyStore();
    const env = {
      MASTER: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    };
    const boot = async (events: typeof seeds) => {
      const sqlite = createNodeSqliteAdapter(file);
      const { app } = await createTestApp({
        registry: appWith([]),
        adapter: sqlite.adapter,
        config: {
          runtime: {
            personalData: {
              keyWrapper: masterKey({ from: "MASTER" }),
              tenantKeys: defineTenantKeyStore(() => tenantKeys),
            },
          },
        },
        env,
        ports,
        events,
      });
      return {
        app,
        stored: async () =>
          (
            await (
              await sqlite.adapter.createStorage()
            ).eventStore.readAll({ afterPosition: 0, limit: 10 })
          ).map(({ id, version }) => [id.startsWith("seed-") ? id : "app", version]),
        stop: async () => {
          await app.stop();
          sqlite.db.close();
        },
      };
    };
    try {
      const first = await boot(seeds);
      await first.app.commands.archiveOrder?.({ orderId: "o-1" });
      await first.stop();
      const again = await boot(seeds);
      expect(await again.stored()).toEqual([
        ["seed-1", 1],
        ["seed-2", 2],
        ["app", 3],
      ]);
      await again.stop();
      const without = await boot([]);
      expect(await without.stored()).toHaveLength(3);
      await without.stop();
    } finally {
      rmSync(directory, { recursive: true });
    }
  });

  it("refuses a later boot over the store it seeded that gives other seeds", async () => {
    const adapter = memory();
    const placed = (aggregateId: string, timestamp?: Date) => ({
      aggregateType: "order",
      aggregateId,
      type: "OrderPlaced",
      payload: { amount: 1 },
      ...(timestamp === undefined ? {} : { timestamp }),
    });
    const first = await createTestApp({
      registry: appWith([]),
      adapter,
      ports,
      events: [placed("o-1", new Date("2025-01-01T00:00:00.000Z"))],
    });
    await first.app.stop();
    const again = (events: readonly ReturnType<typeof placed>[]) =>
      createTestApp({ registry: appWith([]), adapter, ports, events });
    await expect(again([placed("o-1"), placed("o-2")])).rejects.toThrow(
      new ConfigurationError(
        "The store holds 1 seeded events from an earlier boot, and this one gives 2: a boot over a store it seeded gives the same events, or none",
      ),
    );
    await expect(again([placed("o-2")])).rejects.toThrow(
      new ConfigurationError(
        "The store holds seed-1 (order.OrderPlaced of order:o-1 at 2025-01-01T00:00:00.000Z) from an earlier boot, where this one gives seed-1 (order.OrderPlaced of order:o-2): a boot over a store it seeded gives the same events, or none",
      ),
    );
    await expect(again([{ ...placed("o-1"), type: "OrderPaid" }])).rejects.toThrow(
      "where this one gives seed-1 (order.OrderPaid of order:o-1)",
    );
    await expect(again([placed("o-1", new Date("2025-01-02T00:00:00.000Z"))])).rejects.toThrow(
      ConfigurationError,
    );
    const same = await again([placed("o-1", new Date("2025-01-01T00:00:00.000Z"))]);
    await same.app.stop();
  });

  it("tells its seeds from events of other ids, however many the store holds", async () => {
    const adapter = memory();
    const raw = (await adapter.createStorage()).eventStore;
    const archived = (version: number, id: string) =>
      pendingEvent({ aggregateId: "o-0", version, type: "OrderArchived", payload: {}, id });
    await raw.append({
      aggregateType: "order",
      aggregateId: "o-0",
      expectedVersion: 0,
      events: [
        archived(1, "preseed-1"),
        archived(2, "seed-1-copy"),
        ...Array.from({ length: 500 }, (_, index) => archived(index + 3, `old-${index}`)),
      ],
    });
    const seeds = Array.from({ length: 12 }, (_, index) => ({
      aggregateType: "order",
      aggregateId: `o-${index + 1}`,
      type: "OrderPlaced",
      payload: { amount: index + 1 },
    }));
    for (const boot of [1, 2]) {
      const { app } = await createTestApp({ registry: appWith([]), adapter, ports, events: seeds });
      await app.stop();
      const held = [];
      for (let after = 0; ; ) {
        const page = await raw.readAll({ afterPosition: after, limit: 100 });
        const last = page.at(-1);
        if (last === undefined) break;
        held.push(...page);
        after = last.position;
      }
      expect(
        held.slice(502).map(({ id }) => id),
        `boot ${boot}`,
      ).toEqual(seeds.map((_, index) => `seed-${index + 1}`));
    }
  });

  it("refuses a later boot over a store whose seeds have other ids or aggregate types", async () => {
    const stored = async (event: Parameters<typeof pendingEvent>[0]) => {
      const adapter = memory();
      await (await adapter.createStorage()).eventStore.append({
        aggregateType: event.aggregateType ?? "order",
        aggregateId: event.aggregateId,
        expectedVersion: 0,
        events: [pendingEvent(event)],
      });
      return createTestApp({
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
    };
    await expect(
      stored({ aggregateId: "o-1", version: 1, payload: { amount: 1 }, id: "seed-2" }),
    ).rejects.toThrow(
      "The store holds seed-2 (order.OrderPlaced of order:o-1 at 2026-01-01T00:00:00.000Z) from an earlier boot, where this one gives seed-1 (order.OrderPlaced of order:o-1)",
    );
    await expect(
      stored({
        aggregateType: "legacy",
        aggregateId: "o-1",
        version: 1,
        payload: { amount: 1 },
        id: "seed-1",
      }),
    ).rejects.toThrow("The store holds seed-1 (legacy.OrderPlaced of legacy:o-1");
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
