import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Adapter, CreateReadModelRebuildArgs } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { ReadAllArgs } from "../../adapter/storage/event-store.ts";
import type { Table } from "../../adapter/storage/table.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import { type Marks, markedLaterWorld } from "../../adapter/testing/marked-later.ts";
import { unsourcedMark } from "../../adapter/unsourced-rows.ts";
import {
  RebuildSupersededError,
  TenantForgottenError,
  ValidationError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { createMemoryCheckpointStore } from "../../memory/checkpoint-store.ts";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsArgs, fieldBuilder as f } from "../../modules/view.ts";
import { type HandBuiltRegistry, stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { masterKey } from "../personal-data/master-key.ts";
import { defineTenantKeyStore } from "../personal-data/tenant-key-source.ts";
import { DEFAULT_TENANT } from "../personal-data/tenant-keys.ts";
import { keylessWrapping } from "../personal-data/wrapped-keys.ts";
import { redactedFromMark, sealedFromPrefix, tableMark } from "../projection/runner.ts";
import { tracer } from "../telemetry.ts";
import {
  createRecordingLogger,
  orderAggregateEntry,
  unstampedOrderAggregateEntry,
} from "../test-support.ts";
import {
  pendingRebuilds,
  rebuildProgressOf,
  rebuildReadModel,
  rebuildReadModelWith,
  rebuildsPassed,
  resealedMark,
  resetReadModel,
  startedMark,
  startedSealedPrefix,
} from "./rebuild.ts";
import { sealedLayoutOf } from "./sealed-rows.ts";
import { recordSealedForGood, recordSettled } from "./settled-scrubs.ts";
import { eventMark, streamMarkOf } from "./stream-marks.ts";

interface Row {
  readonly orderId: string;
  readonly total: number;
}

let mode: "ok" | "halved" | "throws" = "ok";
let holdProjection: (() => Promise<void>) | undefined;

const writeSide = stamped({
  aggregates: { order: orderAggregateEntry() },
  readModels: {},
} satisfies HandBuiltRegistry);

const registry = stamped({
  ...writeSide,
  readModels: {
    orderSummary: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey().notPersonal(),
          total: f.number(),
        }),
      },
      projections: {
        order: {
          orderPlaced: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { total: number } };
              table: Table<Row>;
            }) => {
              if (mode === "throws") throw new Error("projection broken");
              await holdProjection?.();
              await table.upsert({
                orderId: event.aggregateId,
                total: mode === "halved" ? event.payload.total / 2 : event.payload.total,
              });
            },
          },
        },
      },
      queries: {},
    },
  },
} satisfies HandBuiltRegistry);

// The read model as another version of its code projects it, with another fingerprint.
const doubled = {
  ...registry,
  readModels: {
    orderSummary: {
      ...registry.readModels.orderSummary,
      projections: {
        order: {
          orderPlaced: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { total: number } };
              table: Table<Row>;
            }) => {
              await table.upsert({ orderId: event.aggregateId, total: event.payload.total * 2 });
            },
          },
        },
      },
    },
  },
} satisfies HandBuiltRegistry;

// Its event's payload marks a field personal, which no read model projects.
const customerAggregate = {
  state: { initialState: {} },
  events: {
    customerRegistered: {
      payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.email()) }),
      evolve: () => ({}),
    },
  },
  commands: {},
  policies: {},
  processes: {},
};

const SUBSCRIBER = "projection:orderSummary";

const setUp = async (adapter: Adapter = memory()) => {
  const { logger, entries } = createRecordingLogger();
  const config = {
    storage: adapter,
    ports: { order: { notifier: "memory" } },
    runtime: { dispatcher: { batchSize: 1, projectionBatchTime: "1m" } },
  } as const;
  const app = await createApp({ registry, config, logger });
  const storage = await adapter.createStorage();
  const table = (
    await adapter.createReadModel<Row>({
      name: "orderSummary",
      fields: { orderId: f.string().primaryKey().notPersonal(), total: f.number() },
      logger,
    })
  ).table;
  const rows = () => table.findMany({ orderBy: { field: "orderId", direction: "asc" } });
  return { adapter, app, storage, config, logger, entries, rows };
};

// An adapter on memory whose next rebuild opened after `stallNext` stops where it reads where the
// stream stands, until `release`.
const stallingAdapter = () => {
  const base = memory();
  let stallNext = false;
  let stall: (() => Promise<void>) | undefined;
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let reached = (): void => {};
  const reading = new Promise<void>((resolve) => {
    reached = resolve;
  });
  const adapter: Adapter = {
    ...base,
    createStorage: async () => {
      const storage = await base.createStorage();
      const { eventStore } = storage;
      return {
        ...storage,
        eventStore: {
          ...eventStore,
          lastPosition: async () => {
            await stall?.();
            return eventStore.lastPosition();
          },
        },
      };
    },
    rebuildReadModel: async <Row extends object>(args: CreateReadModelRebuildArgs) => {
      const rebuild = await base.rebuildReadModel<Row>(args);
      if (stallNext) {
        stallNext = false;
        stall = async () => {
          stall = undefined;
          reached();
          await gate;
        };
      }
      return rebuild;
    },
  };
  return {
    adapter,
    stallNext: () => {
      stallNext = true;
    },
    reading,
    release: () => release(),
  };
};

// A rebuild paused before a redaction's scrub of the type it projects was settled, and an order
// placed since.
const pausedBeforeSettled = async () => {
  mode = "halved";
  const setup = await setUp();
  const { app, storage } = setup;
  await app.commands.placeOrder({ orderId: "o-1", total: 10 });
  await app.commands.placeOrder({ orderId: "o-2", total: 20 });
  await app.runUntilIdle();
  await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
  await recordSettled({
    checkpoints: storage.checkpointStore,
    position: (await storage.checkpointStore.get(startedMark("orderSummary"))) + 1,
    types: ["order.OrderPlaced"],
  });
  await app.commands.placeOrder({ orderId: "o-3", total: 30 });
  mode = "ok";
  return setup;
};

describe("rebuild marks", () => {
  it("names each per read model, as the deployment guide documents them", () => {
    expect([
      startedMark("orders"),
      startedSealedPrefix("orders"),
      resealedMark("orders"),
      redactedFromMark("orders"),
      sealedFromPrefix("orders"),
      tableMark("orders"),
    ]).toEqual([
      "read-model:rebuild-started:orders",
      "read-model:rebuild-sealed:orders:",
      "read-model:resealed:orders",
      "read-model:redacted-from:orders",
      "read-model:sealed-from:orders:",
      "read-model:table:orders",
    ]);
  });
});

describe("rebuildProgressOf", () => {
  it("names the read model whose rebuild keeps its progress in the checkpoint, and none for another", () => {
    expect(rebuildProgressOf("rebuild:orders:0000000000000001")).toBe("orders");
    expect(rebuildProgressOf("projection:orders")).toBeNull();
  });
});

describe("pendingRebuilds", () => {
  it("names each read model with rebuild progress once, ignoring every other checkpoint", async () => {
    const checkpoints = createMemoryCheckpointStore();
    await checkpoints.set("policies", 4);
    await checkpoints.set("projection:orderSummary", 4);
    await checkpoints.set("rebuild:orderSummary:0000000000000001", 2);
    await checkpoints.set("rebuild:orderSummary:0000000000000002", 3);
    await checkpoints.set("rebuild:customers:0000000000000003", 1);
    expect([...(await pendingRebuilds(checkpoints))].sort()).toEqual(["customers", "orderSummary"]);
  });
});

describe("rebuildsPassed", () => {
  it("holds once every rebuild of the read model under way projected the position, whatever other checkpoints hold", () => {
    const passed = (checkpoints: readonly Checkpoint[]): boolean =>
      rebuildsPassed({ checkpoints, name: "orders", position: 5 });
    expect(
      passed([
        { subscriber: "rebuild:orders:0000000000000001", position: 5 },
        { subscriber: "rebuild:orders:0000000000000002", position: 6 },
        { subscriber: "rebuild:ordersArchive:0000000000000003", position: 1 },
        { subscriber: "projection:orders", position: 1 },
      ]),
    ).toBe(true);
    expect(
      passed([
        { subscriber: "rebuild:orders:0000000000000001", position: 5 },
        { subscriber: "rebuild:orders:0000000000000002", position: 4 },
      ]),
    ).toBe(false);
  });
});

describe("rebuildReadModel", () => {
  it("rebuilds a read model whose projection was wrong and leaves its checkpoint where it was", async () => {
    mode = "halved";
    const { app, storage, entries, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.commands.payOrder({ orderId: "o-1", method: "card" });
    await app.runUntilIdle();
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 5 },
      { orderId: "o-2", total: 10 },
    ]);

    mode = "ok";
    // The payment is of no use to it, so it goes past without reading it.
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 2,
      position: 3,
      done: true,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
    ]);
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(3);
    expect((await app.getLag()).maxLag).toBe(0);
    expect(entries.filter((entry) => entry.level === "debug")).toEqual(
      [
        { position: 1, events: 1 },
        { position: 3, events: 2 },
      ].map((progress) => ({
        level: "debug",
        message: "read model rebuild progressed",
        fields: { readModel: "orderSummary", ...progress },
      })),
    );
    expect(entries).toContainEqual({
      level: "info",
      message: "read model rebuilt",
      fields: { readModel: "orderSummary", events: 2, position: 3 },
    });
    await app.stop();
  });

  it("reads more events at once as batches go through, and no further than maxEvents", async () => {
    mode = "ok";
    const { app, entries } = await setUp();
    for (const order of [1, 2, 3, 4, 5, 6, 7]) {
      await app.commands.placeOrder({ orderId: `o-${order}`, total: order });
    }
    const batches = (): readonly unknown[] =>
      entries
        .splice(0)
        .filter(({ message }) => message === "read model rebuild progressed")
        .map(({ fields }) => fields?.position);
    await app.rebuildReadModel("orderSummary");
    expect(batches()).toEqual([1, 3, 7]);
    expect(await app.rebuildReadModel("orderSummary", { maxEvents: 6 })).toEqual({
      events: 6,
      position: 6,
      done: false,
    });
    expect(batches()).toEqual([1, 3, 6]);
    await app.stop();
  });

  // An adapter on memory that says what its event store is asked for, and may not know how to skip.
  const askedAdapter = (skips: boolean) => {
    const base = memory();
    const asked: ReadAllArgs[] = [];
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        return {
          ...storage,
          eventStore: {
            ...storage.eventStore,
            readAll: ({ skip, ...args }) => {
              asked.push(skip === undefined ? args : { ...args, skip });
              return storage.eventStore.readAll(
                skips && skip !== undefined ? { ...args, skip } : args,
              );
            },
          },
        };
      },
    };
    return { adapter, asked };
  };

  it.each([
    { store: "a store that skips them", skips: true },
    { store: "one that does not", skips: false },
  ])("goes past the events it has no use for, on $store", async ({ skips }) => {
    mode = "ok";
    const { adapter, asked } = askedAdapter(skips);
    const { app, storage, rows } = await setUp(adapter);
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.payOrder({ orderId: "o-1", method: "card" });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.commands.payOrder({ orderId: "o-2", method: "card" });
    await app.runUntilIdle();
    asked.length = 0;
    const end = await storage.eventStore.lastPosition();
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: skips ? 2 : end,
      position: end,
      done: true,
    });
    expect(asked[0]?.skip).toEqual({
      kinds: [{ aggregateType: "order", type: "OrderPaid" }],
      through: end,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
    ]);
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(end);
    await app.stop();
  });

  it("goes past so many of them at a time, and finds what comes after", async () => {
    mode = "ok";
    const { adapter, asked } = askedAdapter(true);
    const { app, storage, rows } = await setUp(adapter);
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.payOrder({ orderId: "o-1", method: "card" });
    const [, paid] = await storage.eventStore.readAll({ afterPosition: 0, limit: 2 });
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-1",
      expectedVersion: 2,
      events: Array.from({ length: 20_000 }, (_, index) => ({
        ...(paid as StoredEvent),
        id: `again-${index}`,
        version: index + 3,
      })),
    });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    asked.length = 0;
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 2,
      position: 20_003,
      done: true,
    });
    expect(asked.map(({ afterPosition, skip }) => [afterPosition, skip?.through])).toEqual([
      [0, 10_000],
      [1, 10_001],
      [10_001, 20_001],
      [20_001, 20_003],
    ]);
    expect(await rows()).toHaveLength(2);

    // A slice ends though it projects nothing, and the next goes on from where it got.
    const slices: unknown[] = [];
    for (let done = false; !done; ) {
      const slice = await app.rebuildReadModel("orderSummary", { maxEvents: 90 });
      slices.push([slice.events, slice.position]);
      done = slice.done;
    }
    expect(slices).toEqual([
      [1, 10_001],
      [0, 20_001],
      [1, 20_003],
    ]);
    await app.stop();
  });

  it("names who runs it in its log lines, through as or its own argument, and refuses an actor as would", async () => {
    mode = "ok";
    const { app, config, entries } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.as("operator-1").rebuildReadModel("orderSummary");
    expect(entries).toContainEqual({
      level: "info",
      message: "read model rebuilt",
      fields: { readModel: "orderSummary", events: 2, position: 2, actor: "operator-1" },
    });
    const { logger, entries: own } = createRecordingLogger();
    await rebuildReadModel({
      registry,
      config,
      name: "orderSummary",
      logger,
      maxEvents: 1,
      actor: "operator-2",
    });
    expect(own).toContainEqual({
      level: "info",
      message: "read model rebuild paused",
      fields: { readModel: "orderSummary", events: 1, position: 1, actor: "operator-2" },
    });
    await expect(
      rebuildReadModel({ registry, config, name: "orderSummary", actor: "" }),
    ).rejects.toBeInstanceOf(ValidationError);
    await app.stop();
  });

  it("projects few events at a time where it lacks the keys of persons they do not name", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const reads: number[] = [];
    const storage: Adapter = {
      ...adapter,
      createStorage: async () => {
        const opened = await adapter.createStorage();
        return {
          ...opened,
          eventStore: {
            ...opened.eventStore,
            readAll: (range) => {
              reads.push(range.afterPosition);
              return opened.eventStore.readAll(range);
            },
          },
        };
      },
    };
    const world = markedLaterWorld(adapter);
    const marks: Marks = { name: "sealed", referrer: "sealed" };
    const first = await world.deploy({ marks });
    const referrers = ["a", "b", "c", "d", "e", "f", "g"];
    for (const referrer of referrers) await first.register(referrer, "nobody");
    for (const referrer of referrers) await first.register(`of-${referrer}`, referrer);
    await first.app.stop();
    reads.length = 0;
    expect(await world.rebuild({ marks, storage, batchSize: 1 })).toMatchObject({ done: true });
    expect(reads).toEqual([0, 1, 3, 7, 8, 9, 10, 11, 12, 13, 14]);
    await world.stopAll();
    db.close();
  });

  it("sets the checkpoint to the rebuilt position, so the new table gets every event once", async () => {
    mode = "ok";
    const { app, storage, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    await storage.checkpointStore.set(SUBSCRIBER, 40);
    await app.rebuildReadModel("orderSummary");
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(1);

    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await storage.checkpointStore.set(SUBSCRIBER, 0);
    expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ position: 2 });
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(2);
    await app.runUntilIdle();
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
    ]);
    await app.stop();
  });

  it("aborts and leaves the live read model alone when a projection throws", async () => {
    mode = "ok";
    const { app, storage, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();

    mode = "throws";
    await expect(app.rebuildReadModel("orderSummary")).rejects.toThrow("projection broken");
    expect(await rows()).toEqual([{ orderId: "o-1", total: 10 }]);
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(1);
    mode = "ok";
    await app.stop();
  });

  it("works on its own, before the read model ever had a table, and closes what it opened, whatever the logger throws", async () => {
    mode = "ok";
    const base = memory();
    let closes = 0;
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        return {
          ...storage,
          close: async () => {
            closes += 1;
            await storage.close();
          },
        };
      },
    };
    const config = { storage: adapter, ports: { order: { notifier: "memory" } } };
    const writer = await createApp({ registry: writeSide, config });
    await writer.commands.placeOrder({ orderId: "o-1", total: 7 });
    await writer.stop();
    closes = 0;

    const logged: string[] = [];
    const failing = (message: string): void => {
      logged.push(message);
      throw new Error("log sink is down");
    };
    const logger = { debug: failing, info: failing, warn: failing, error: failing };
    expect(await rebuildReadModel({ registry, config, name: "orderSummary", logger })).toEqual({
      events: 1,
      position: 1,
      done: true,
    });
    expect(logged).toEqual(expect.arrayContaining(["read model rebuilt"]));
    expect(closes).toBe(1);
    const app = await createApp({ registry, config });
    expect((await app.getLag()).subscribers).toContainEqual({
      subscriber: SUBSCRIBER,
      position: 1,
      lag: 0,
    });
    const table = (
      await adapter.createReadModel<Row>({
        name: "orderSummary",
        fields: { orderId: f.string().primaryKey().notPersonal(), total: f.number() },
        logger: silentLogger,
      })
    ).table;
    expect(await table.findMany()).toEqual([{ orderId: "o-1", total: 7 }]);
    await app.stop();
  });

  it("opens a file encrypted under the tenant's keys through them, with its logger, and closes the store if it fails", async () => {
    mode = "ok";
    const env = {
      MASTER: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    };
    const records = createMemoryTenantKeyStore();
    let closed = 0;
    const store: TenantKeyStore = {
      ...records,
      close: async () => {
        closed += 1;
      },
    };
    const keys = {
      keyWrapper: masterKey({ from: "MASTER" }),
      tenantKeys: defineTenantKeyStore(() => store),
    };
    const encrypted = (opened: Adapter): Adapter => ({
      ...memory(),
      encryptedFile: {
        database: "app.db",
        open: async ({ logger }) => {
          logger.info("file opened");
          return opened;
        },
      },
    });
    const base = memory();
    const config = {
      storage: encrypted(base),
      ports: { order: { notifier: "memory" } },
      runtime: { personalData: keys },
    };
    const writer = await createApp({ registry: writeSide, config, env, tenant: "acme" });
    await writer.commands.placeOrder({ orderId: "o-1", total: 7 });
    await writer.stop();
    closed = 0;
    const { logger, entries } = createRecordingLogger();
    expect(
      await rebuildReadModel({
        registry,
        config,
        env,
        tenant: "acme",
        name: "orderSummary",
        logger,
      }),
    ).toEqual({ events: 1, position: 1, done: true });
    expect(closed).toBe(1);
    expect(entries.map(({ message }) => message)).toContain("file opened");

    const broken: Adapter = {
      ...memory(),
      createStorage: async () => {
        throw new Error("the disk is gone");
      },
    };
    await expect(
      rebuildReadModel({
        registry,
        config: { ...config, storage: encrypted(broken) },
        env,
        tenant: "acme",
        name: "orderSummary",
      }),
    ).rejects.toThrow("the disk is gone");
    expect(closed).toBe(2);
    // With no file to open, or a store with nothing to close, the storage's error is the one.
    const { close: _, ...lasting } = store;
    for (const failing of [
      { ...config, storage: broken },
      {
        ...config,
        storage: encrypted(broken),
        runtime: { personalData: { ...keys, tenantKeys: defineTenantKeyStore(() => lasting) } },
      },
    ]) {
      await expect(
        rebuildReadModel({ registry, config: failing, env, tenant: "acme", name: "orderSummary" }),
      ).rejects.toThrow("the disk is gone");
    }
    expect(closed).toBe(2);
  });

  it("refuses to rebuild a read model of a forgotten tenant", async () => {
    mode = "ok";
    const config = { storage: memory(), ports: { order: { notifier: "memory" } } };
    const writer = await createApp({ registry, config });
    await writer.commands.placeOrder({ orderId: "o-1", total: 7 });
    await writer.forgetTenant("default");
    await writer.stop();
    await expect(
      rebuildReadModel({ registry, config, name: "orderSummary", logger: silentLogger }),
    ).rejects.toThrow(TenantForgottenError);
  });

  it("refuses to rebuild a read model of a forgotten tenant on a database the forgetting never reached", async () => {
    mode = "ok";
    const env = {
      MASTER: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    };
    const records = createMemoryTenantKeyStore();
    const config = {
      storage: memory(),
      ports: { order: { notifier: "memory" } },
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "MASTER" }),
          tenantKeys: defineTenantKeyStore(() => records),
        },
      },
    };
    const writer = await createApp({ registry, config, env });
    await writer.commands.placeOrder({ orderId: "o-1", total: 7 });
    await writer.forgetTenant("default");
    await writer.stop();
    await expect(
      rebuildReadModel({
        registry,
        config: { ...config, storage: memory() },
        env,
        name: "orderSummary",
      }),
    ).rejects.toThrow(TenantForgottenError);
  });

  it("needs no key for a project that marks nothing personal, and asks for them once a read model or an event does", async () => {
    mode = "ok";
    const file = join(mkdtempSync(join(tmpdir(), "bounda-rebuild-keys-")), "app.db");
    const config = {
      storage: createNodeSqliteAdapter(file).adapter,
      ports: { order: { notifier: "memory" } },
    };
    // Without keys, a remembered answer is kept as it is, sealed under nothing.
    const writer = await createApp({ registry, config });
    const placed = await writer.commands.placeOrder(
      { orderId: "o-1", total: 7 },
      { idempotencyKey: "k-1" },
    );
    expect(
      await writer.commands.placeOrder({ orderId: "o-1", total: 7 }, { idempotencyKey: "k-1" }),
    ).toEqual(placed);
    await writer.stop();
    expect(
      await rebuildReadModel({ registry, config, name: "orderSummary", logger: silentLogger }),
    ).toMatchObject({ done: true });
    const sealing = {
      ...registry,
      readModels: {
        orderSummary: {
          ...registry.readModels.orderSummary,
          view: {
            fields: ({ f }: FieldsArgs) => ({
              orderId: f.string().primaryKey().person(),
              total: f.number().personal(),
            }),
          },
        },
      },
    } as unknown as Registry;
    // As when only an event's payload marks a field personal.
    const marking = stamped({
      ...registry,
      aggregates: { ...registry.aggregates, customer: customerAggregate },
    } as unknown as HandBuiltRegistry);
    for (const asking of [sealing, marking]) {
      await expect(
        rebuildReadModel({ registry: asking, config, name: "orderSummary", logger: silentLogger }),
      ).rejects.toThrow(
        "The registry marks personal fields, or an earlier deploy did for events the store holds, so runtime.personalData.keyWrapper must wrap their keys",
      );
    }
  });

  it("is rebuilt, what it wrote in the clear sealed, once a later deploy marks the field personal again", async () => {
    mode = "ok";
    const labelled = (personal: boolean) =>
      stamped({
        ...writeSide,
        readModels: {
          orderSummary: {
            view: {
              fields: ({ f }: FieldsArgs) => ({
                orderId: f.string().primaryKey().person(),
                label: personal ? f.string().personal() : f.string().notPersonal(),
              }),
            },
            projections: {
              order: {
                orderPlaced: {
                  project: async ({
                    event,
                    table,
                  }: {
                    event: { aggregateId: string; payload: { total: number } };
                    table: Table<{ orderId: string; label: string }>;
                  }) => {
                    await table.upsert({
                      orderId: event.aggregateId,
                      label: `total ${event.payload.total}`,
                    });
                  },
                },
              },
            },
            queries: {},
          },
        },
      } satisfies HandBuiltRegistry);
    const { adapter, db } = createNodeSqliteAdapter();
    const env = {
      MASTER: Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"),
    };
    const records = createMemoryTenantKeyStore();
    const config = {
      storage: adapter,
      ports: { order: { notifier: "memory" } },
      runtime: {
        personalData: {
          keyWrapper: masterKey({ from: "MASTER" }),
          tenantKeys: defineTenantKeyStore(() => records),
          forgetLedger: { store: memory() },
        },
      },
    };
    const labels = (): unknown[] =>
      db
        .prepare("SELECT label FROM bounda_rm_order_summary")
        .all()
        .map(({ label }) => label);
    const sealed = await createApp({ registry: labelled(true), config, env });
    await sealed.commands.placeOrder({ orderId: "o-1", total: 10 });
    await sealed.runUntilIdle();
    await sealed.stop();
    await rebuildReadModel({ registry: labelled(false), config, env, name: "orderSummary" });
    expect(labels()).toEqual(["total 10"]);

    const again = await createApp({ registry: labelled(true), config, env });
    await again.runUntilIdle();
    expect(labels()).not.toContain("total 10");
    await again.stop();
  });

  it("ends the rebuild and closes the storage when a step before the first batch fails", async () => {
    mode = "ok";
    const base = memory();
    const ended: string[] = [];
    let closes = 0;
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        return {
          ...storage,
          close: async () => {
            closes += 1;
            await storage.close();
          },
        };
      },
      rebuildReadModel: async <Row extends object>(args: CreateReadModelRebuildArgs) => {
        const rebuild = await base.rebuildReadModel<Row>(args);
        return {
          ...rebuild,
          transact: async () => {
            throw new Error("checkpoints unwritable");
          },
          abort: async () => {
            ended.push("abort");
            await rebuild.abort();
          },
        };
      },
    };
    const config = { storage: adapter, ports: { order: { notifier: "memory" } } };
    await expect(
      rebuildReadModel({ registry, config, name: "orderSummary", logger: silentLogger }),
    ).rejects.toThrow("checkpoints unwritable");
    expect(ended).toEqual(["abort"]);
    expect(closes).toBe(1);
  });

  it("rebuilds in slices, keeping the live table until the last one and resuming each time", async () => {
    mode = "halved";
    const { app, storage, entries, rows } = await setUp();
    for (const [orderId, total] of [
      ["o-1", 10],
      ["o-2", 20],
      ["o-3", 30],
    ] as const) {
      await app.commands.placeOrder({ orderId, total });
    }
    await app.runUntilIdle();

    mode = "ok";
    expect(await app.rebuildReadModel("orderSummary", { maxEvents: 2 })).toEqual({
      events: 2,
      position: 2,
      done: false,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 5 },
      { orderId: "o-2", total: 10 },
      { orderId: "o-3", total: 15 },
    ]);
    expect(await app.pendingRebuilds()).toEqual(["orderSummary"]);
    const progress = (await storage.checkpointStore.list()).filter(({ subscriber }) =>
      subscriber.startsWith("rebuild:"),
    );
    expect(progress).toEqual([
      { subscriber: expect.stringMatching(/^rebuild:orderSummary:[0-9a-f]{16}$/), position: 2 },
    ]);
    expect(entries).toContainEqual({
      level: "info",
      message: "read model rebuild paused",
      fields: { readModel: "orderSummary", events: 2, position: 2 },
    });

    expect(await app.rebuildReadModel("orderSummary", { maxEvents: 2 })).toEqual({
      events: 1,
      position: 3,
      done: true,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
      { orderId: "o-3", total: 30 },
    ]);
    expect(await app.pendingRebuilds()).toEqual([]);
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(3);
    await app.stop();
  });

  it("leaves the table as it is, and no rebuild pending, when it is no longer needed once it starts, and carries on with a paused one all the same", async () => {
    mode = "halved";
    const { app, config, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    mode = "ok";
    const args = {
      registry,
      config,
      name: "orderSummary",
      tenant: DEFAULT_TENANT,
      wrapping: keylessWrapping(),
      pendingRecipients: [],
      tracer,
    };
    const halved = [
      { orderId: "o-1", total: 5 },
      { orderId: "o-2", total: 10 },
    ];

    expect(await rebuildReadModelWith({ ...args, needed: async () => false })).toEqual({
      events: 0,
      position: 0,
      done: true,
    });
    expect(await rows()).toEqual(halved);
    expect(await app.pendingRebuilds()).toEqual([]);

    expect(await rebuildReadModelWith({ ...args, maxEvents: 1, needed: async () => true })).toEqual(
      {
        events: 1,
        position: 1,
        done: false,
      },
    );
    expect(await rows()).toEqual(halved);
    expect(await rebuildReadModelWith({ ...args, needed: async () => false })).toEqual({
      events: 1,
      position: 2,
      done: true,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
    ]);
    await app.stop();
  });

  it("starts again from a fresh table when the read model's code changed while it was paused", async () => {
    mode = "ok";
    const { app, config, storage, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });

    expect(await rebuildReadModel({ registry: doubled, config, name: "orderSummary" })).toEqual({
      events: 2,
      position: 2,
      done: true,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 20 },
      { orderId: "o-2", total: 40 },
    ]);
    expect(
      (await storage.checkpointStore.list()).filter(({ subscriber }) =>
        subscriber.startsWith("rebuild:"),
      ),
    ).toEqual([]);
    await app.stop();
  });

  it("starts again from a fresh shadow when a redaction's scrub was settled before the one it resumes projected it", async () => {
    mode = "halved";
    const { app, storage, entries, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
    await recordSettled({
      checkpoints: storage.checkpointStore,
      position: (await storage.checkpointStore.get(startedMark("orderSummary"))) + 1,
      types: ["order.OrderPlaced"],
    });
    await app.commands.placeOrder({ orderId: "o-3", total: 30 });

    mode = "ok";
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 3,
      position: 3,
      done: true,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
      { orderId: "o-3", total: 30 },
    ]);
    expect(entries).toContainEqual({
      level: "info",
      message: "read model rebuild started again from a fresh shadow",
      fields: { readModel: "orderSummary" },
    });
    await app.stop();
  });

  it("starts again from a fresh shadow when the backfill sealed for good what an event of a type it projects held, after the one it resumes started, with no event since", async () => {
    mode = "halved";
    const { app, storage, entries, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
    await recordSealedForGood({
      checkpoints: storage.checkpointStore,
      types: ["order.OrderPlaced"],
    });

    mode = "ok";
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 2,
      position: 2,
      done: true,
    });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
    ]);
    expect(entries).toContainEqual({
      level: "info",
      message: "read model rebuild started again from a fresh shadow",
      fields: { readModel: "orderSummary" },
    });
    await app.stop();
  });

  it("goes on with the shadow it resumes when the backfill sealed for good before it started", async () => {
    mode = "halved";
    const { app, storage, entries, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    await recordSealedForGood({
      checkpoints: storage.checkpointStore,
      types: ["order.OrderPlaced"],
    });
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });

    mode = "ok";
    expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ done: true });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 5 },
      { orderId: "o-2", total: 20 },
    ]);
    expect(entries.map(({ message }) => message)).not.toContain(
      "read model rebuild started again from a fresh shadow",
    );
    await app.stop();
  });

  // Sealed again on the copy, the seal takes a mark the one it resumes started after never held.
  it.each([
    ["without a seal the one it resumes started after", 0],
    ["sealed again as often", 1],
  ])(
    "starts again from a fresh shadow when the stream went back to a copy %s",
    async (_, again) => {
      mode = "halved";
      const { app, storage, entries, rows } = await setUp();
      await app.commands.placeOrder({ orderId: "o-1", total: 10 });
      await app.commands.placeOrder({ orderId: "o-2", total: 20 });
      await app.runUntilIdle();
      await recordSealedForGood({
        checkpoints: storage.checkpointStore,
        types: ["order.OrderPlaced"],
      });
      await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
      await storage.checkpointStore.remove("read-models:sealed-for-good:order.OrderPlaced");
      await storage.checkpointStore.remove("read-models:last-settled");
      for (let seal = 0; seal < again; seal += 1) {
        await recordSealedForGood({
          checkpoints: storage.checkpointStore,
          types: ["order.OrderPlaced"],
        });
      }

      mode = "ok";
      expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ done: true });
      expect(await rows()).toEqual([
        { orderId: "o-1", total: 10 },
        { orderId: "o-2", total: 20 },
      ]);
      expect(entries).toContainEqual({
        level: "info",
        message: "read model rebuild started again from a fresh shadow",
        fields: { readModel: "orderSummary" },
      });
      await app.stop();
    },
  );

  it("starts again within the slice it was given, with what the app checked at its start", async () => {
    const { app, storage } = await pausedBeforeSettled();
    // As newer code that declares a category records it, which a start of this code refuses.
    await storage.personalKeys.recordCategories(["loyalty"]);
    expect(await app.rebuildReadModel("orderSummary", { maxEvents: 1 })).toEqual({
      events: 1,
      position: 1,
      done: false,
    });
    await app.stop();
  });

  it("starts again for whom it runs", async () => {
    const { app, config } = await pausedBeforeSettled();
    const { logger, entries } = createRecordingLogger();
    await rebuildReadModel({ registry, config, name: "orderSummary", logger, actor: "operator-1" });
    expect(entries).toContainEqual({
      level: "info",
      message: "read model rebuilt",
      fields: { readModel: "orderSummary", events: 3, position: 3, actor: "operator-1" },
    });
    await app.stop();
  });

  it("starts again from a fresh shadow when such a scrub is settled while it projects", async () => {
    mode = "halved";
    const { app, storage, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
    const startedAt = await storage.checkpointStore.get(startedMark("orderSummary"));
    await app.commands.placeOrder({ orderId: "o-3", total: 30 });

    mode = "ok";
    holdProjection = async () => {
      holdProjection = undefined;
      await recordSettled({
        checkpoints: storage.checkpointStore,
        position: startedAt + 1,
        types: ["order.OrderPlaced"],
      });
    };
    expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ done: true });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
      { orderId: "o-3", total: 30 },
    ]);
    await app.stop();
  });

  it("goes on with the shadow it resumes when the scrub settled since is of a type it does not project", async () => {
    mode = "halved";
    const { app, storage, entries, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
    await recordSettled({
      checkpoints: storage.checkpointStore,
      position: (await storage.checkpointStore.get(startedMark("orderSummary"))) + 1,
      types: ["order.OrderPaid", "customer.AddressSet"],
    });
    await app.commands.placeOrder({ orderId: "o-3", total: 30 });

    mode = "ok";
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 2,
      position: 3,
      done: true,
    });
    // The first order was copied into the shadow before, halved.
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 5 },
      { orderId: "o-2", total: 20 },
      { orderId: "o-3", total: 30 },
    ]);
    expect(entries.map(({ message }) => message)).not.toContain(
      "read model rebuild started again from a fresh shadow",
    );
    await app.stop();
  });

  it("records, with the table it puts in place, where the stream stood when it started", async () => {
    mode = "ok";
    const { app, storage } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    // As the live table's, filled later than the rebuild starts.
    await storage.checkpointStore.set(redactedFromMark("orderSummary"), 99);
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    expect(await storage.checkpointStore.get(redactedFromMark("orderSummary"))).toBe(99);
    // Drawn afresh by each table put in place, and by no paused slice.
    const marks = [await storage.checkpointStore.get(tableMark("orderSummary"))];
    expect(marks).toEqual([0]);

    const sealedFrom = async (prefix: string) =>
      (await storage.checkpointStore.list()).filter(({ subscriber }) =>
        subscriber.startsWith(prefix),
      );
    expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ done: true });
    expect(await storage.checkpointStore.get(redactedFromMark("orderSummary"))).toBe(1);
    expect(await sealedFrom(sealedFromPrefix("orderSummary"))).toEqual([]);
    marks.push(await storage.checkpointStore.get(tableMark("orderSummary")));
    // A seal the stream no longer holds, as the live table's from a copy of it.
    await storage.checkpointStore.set(`${sealedFromPrefix("orderSummary")}customer.AddressSet`, 7);
    await recordSealedForGood({
      checkpoints: storage.checkpointStore,
      types: ["customer.NameSet"],
    });
    const mark = await storage.checkpointStore.get("read-models:sealed-for-good:customer.NameSet");
    expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ done: true });
    expect(await storage.checkpointStore.get(redactedFromMark("orderSummary"))).toBe(2);
    expect(await sealedFrom(sealedFromPrefix("orderSummary"))).toEqual([
      { subscriber: `${sealedFromPrefix("orderSummary")}customer.AddressSet`, position: 0 },
      { subscriber: `${sealedFromPrefix("orderSummary")}customer.NameSet`, position: mark },
    ]);
    // Its start reads as none once the table is in place.
    expect(await sealedFrom(startedSealedPrefix("orderSummary"))).toEqual([
      { subscriber: `${startedSealedPrefix("orderSummary")}customer.NameSet`, position: 0 },
    ]);
    expect(await storage.checkpointStore.get(startedMark("orderSummary"))).toBe(0);
    marks.push(await storage.checkpointStore.get(tableMark("orderSummary")));
    expect(new Set(marks).size).toBe(3);
    await app.stop();
  });

  it("keeps the checkpoint and the progress of a read model in a database of its own there", async () => {
    mode = "ok";
    const main = memory();
    const reporting = memory();
    const config = {
      storage: main,
      readModels: { orderSummary: reporting },
      ports: { order: { notifier: "memory" } },
      runtime: { dispatcher: { batchSize: 1 } },
    };
    const app = await createApp({ registry, config });
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    const mainCheckpoints = (await main.createStorage()).checkpointStore;
    const reportingCheckpoints = (await reporting.createStorage()).checkpointStore;
    expect(await reportingCheckpoints.get(SUBSCRIBER)).toBe(2);
    expect(await mainCheckpoints.get(SUBSCRIBER)).toBe(0);

    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });
    expect(await app.pendingRebuilds()).toEqual(["orderSummary"]);
    expect((await mainCheckpoints.list()).map(({ subscriber }) => subscriber)).not.toContainEqual(
      expect.stringMatching(/^rebuild:/),
    );
    await reportingCheckpoints.set(SUBSCRIBER, 0);
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 1,
      position: 2,
      done: true,
    });
    expect(await app.pendingRebuilds()).toEqual([]);
    expect(await reportingCheckpoints.get(SUBSCRIBER)).toBe(2);
    expect((await app.getLag()).subscribers).toContainEqual({
      subscriber: SUBSCRIBER,
      position: 2,
      lag: 0,
    });
    await app.stop();
  });

  it("marks the checkpoint of a read model in a database of its own with the event it stands at, and no other", async () => {
    mode = "ok";
    const main = memory();
    const reporting = memory();
    const base = { ports: { order: { notifier: "memory" } } };
    const app = await createApp({
      registry,
      config: { ...base, storage: main, readModels: { orderSummary: reporting } },
    });
    const reportingCheckpoints = (await reporting.createStorage()).checkpointStore;
    const mark = streamMarkOf(SUBSCRIBER);
    // Nothing projected, nothing marked.
    await app.rebuildReadModel("orderSummary");
    expect(await reportingCheckpoints.list()).not.toContainEqual(
      expect.objectContaining({ subscriber: mark }),
    );
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    const [, second] = await app.events.read({ limit: 10 });
    expect(await reportingCheckpoints.get(mark)).toBe(eventMark(second?.id ?? ""));
    await reportingCheckpoints.remove(mark);
    await app.rebuildReadModel("orderSummary");
    expect(await reportingCheckpoints.get(mark)).toBe(eventMark(second?.id ?? ""));
    await app.stop();

    // On the storage's database, named there or not, nothing is marked.
    for (const readModels of [{}, { orderSummary: main }]) {
      const same = memory();
      const on = await createApp({
        registry,
        config: {
          ...base,
          storage: same,
          readModels: "orderSummary" in readModels ? { orderSummary: same } : {},
        },
      });
      await on.commands.placeOrder({ orderId: "o-1", total: 10 });
      await on.runUntilIdle();
      await on.rebuildReadModel("orderSummary");
      const rows = (await (await same.createStorage()).checkpointStore.list()).map(
        ({ subscriber }) => subscriber,
      );
      expect(rows).toContain(SUBSCRIBER);
      expect(rows.filter((row) => row.startsWith("restore:"))).toEqual([]);
      await on.stop();
    }
  });

  it("empties a read model and projects it again from the start, once every rebuild of it is fenced off and the batch under way is done", async () => {
    mode = "ok";
    const main = memory();
    const reporting = memory();
    const app = await createApp({
      registry,
      config: {
        storage: main,
        readModels: { orderSummary: reporting },
        ports: { order: { notifier: "memory" } },
      },
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    const fields = { orderId: f.string().primaryKey().notPersonal(), total: f.number() };
    const storage = await reporting.createReadModel<Record<string, unknown>>({
      name: "orderSummary",
      fields,
      logger: silentLogger,
    });
    const marks = [
      redactedFromMark("orderSummary"),
      `${sealedFromPrefix("orderSummary")}order.OrderPlaced`,
      `${startedSealedPrefix("orderSummary")}order.OrderPlaced`,
    ];
    for (const mark of marks) await storage.checkpointStore.set(mark, 1);
    await storage.checkpointStore.set(tableMark("orderSummary"), 1);
    await storage.checkpointStore.set(unsourcedMark("orderSummary"), 1);
    let release = (): void => undefined;
    const holding = new Promise<void>((started) => {
      void storage.transact({
        subscriber: SUBSCRIBER,
        wait: true,
        work: async ({ table }) => {
          await table.upsert({ orderId: "o-9", total: 9 });
          await new Promise<void>((resolve) => {
            release = resolve;
            started();
          });
        },
      });
    });
    await holding;
    let asked = (): void => undefined;
    const waiting = new Promise<void>((resolve) => {
      asked = resolve;
    });
    const reset = resetReadModel({
      readModel: {
        name: "orderSummary",
        storage: {
          ...storage,
          transact: (args) => {
            asked();
            return storage.transact(args);
          },
        },
        layout: sealedLayoutOf({ readModel: "orderSummary", fields }),
      },
      adapter: reporting,
      logger: silentLogger,
    });
    // The batch ends only once the reset asked for its lock.
    await waiting;
    release();
    await reset;
    expect(await storage.table.findMany()).toEqual([]);
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(0);
    const left = (await storage.checkpointStore.list()).map(({ subscriber }) => subscriber);
    for (const mark of [...marks, unsourcedMark("orderSummary")]) {
      expect(left).not.toContain(mark);
    }
    // The table emptied takes the place of the one before, and keeps its mark as it fills.
    const table = await storage.checkpointStore.get(tableMark("orderSummary"));
    expect(table).not.toBe(0);
    expect(table).not.toBe(1);
    await app.runUntilIdle();
    expect(await storage.table.findMany()).toEqual([{ orderId: "o-1", total: 10 }]);
    expect(await storage.checkpointStore.get(tableMark("orderSummary"))).toBe(table);
    await app.stop();
  });

  it("records, as the projection fills the table from the start, where the stream stood and the seals for good it held before its first batch, of every type", async () => {
    mode = "ok";
    const { adapter, app, storage, logger } = await setUp();
    for (const orderId of ["o-1", "o-2", "o-3"]) {
      await app.commands.placeOrder({ orderId, total: 10 });
    }
    await app.runUntilIdle();
    await recordSealedForGood({
      checkpoints: storage.checkpointStore,
      types: ["customer.NameSet"],
    });
    const fields = { orderId: f.string().primaryKey().notPersonal(), total: f.number() };
    await resetReadModel({
      readModel: {
        name: "orderSummary",
        storage: await adapter.createReadModel({ name: "orderSummary", fields, logger }),
        layout: sealedLayoutOf({ readModel: "orderSummary", fields }),
      },
      adapter,
      logger,
    });
    await app.runUntilIdle();
    expect(await storage.checkpointStore.get(SUBSCRIBER)).toBe(3);
    expect(await storage.checkpointStore.get(redactedFromMark("orderSummary"))).toBe(3);
    expect(
      await storage.checkpointStore.get(`${sealedFromPrefix("orderSummary")}customer.NameSet`),
    ).toBe(await storage.checkpointStore.get("read-models:sealed-for-good:customer.NameSet"));

    await app.commands.placeOrder({ orderId: "o-4", total: 10 });
    await app.runUntilIdle();
    expect(await storage.checkpointStore.get(redactedFromMark("orderSummary"))).toBe(3);
    await app.stop();
  });

  it("stops a rebuild another one took over, which carries on from where it got", async () => {
    mode = "ok";
    const { app, rows } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = (): void => {};
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    holdProjection = async () => {
      holdProjection = undefined;
      entered();
      await gate;
    };

    const first = app.rebuildReadModel("orderSummary");
    await holding;
    const second = app.rebuildReadModel("orderSummary");
    release();
    await expect(first).rejects.toBeInstanceOf(RebuildSupersededError);
    expect(await second).toEqual({ events: 1, position: 2, done: true });
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
    ]);
    expect(await app.pendingRebuilds()).toEqual([]);
    await app.stop();
  });

  it.each([
    [
      "a seal for good",
      (checkpoints: CheckpointStore) =>
        recordSealedForGood({ checkpoints, types: ["order.OrderPlaced"] }),
    ],
    [
      "a redaction's scrub settled",
      (checkpoints: CheckpointStore) =>
        recordSettled({ checkpoints, position: 3, types: ["order.OrderPlaced"] }),
    ],
  ])(
    "writes nothing over the start of the rebuild that took over while it read where the stream stood, so that one sees %s in between",
    async (_, unreadable) => {
      mode = "halved";
      const { adapter, stallNext, reading, release } = stallingAdapter();
      const { app, storage, entries, rows } = await setUp(adapter);
      await app.commands.placeOrder({ orderId: "o-1", total: 10 });
      await app.commands.placeOrder({ orderId: "o-2", total: 20 });
      await app.runUntilIdle();

      stallNext();
      const first = app.rebuildReadModel("orderSummary");
      await reading;
      expect(await app.rebuildReadModel("orderSummary", { maxEvents: 1 })).toMatchObject({
        done: false,
      });
      await app.commands.placeOrder({ orderId: "o-3", total: 30 });
      await unreadable(storage.checkpointStore);
      const checkpoints = await storage.checkpointStore.list();
      release();
      await expect(first).rejects.toBeInstanceOf(RebuildSupersededError);
      expect(await storage.checkpointStore.list()).toEqual(checkpoints);

      mode = "ok";
      expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ done: true });
      expect(await rows()).toEqual([
        { orderId: "o-1", total: 10 },
        { orderId: "o-2", total: 20 },
        { orderId: "o-3", total: 30 },
      ]);
      expect(entries).toContainEqual({
        level: "info",
        message: "read model rebuild started again from a fresh shadow",
        fields: { readModel: "orderSummary" },
      });
      await app.stop();
    },
  );

  it("puts every row in place when another version of its code took the shadow over while it was paused", async () => {
    mode = "ok";
    const { adapter, stallNext, reading, release } = stallingAdapter();
    const { app, config, rows } = await setUp(adapter);
    for (const [orderId, total] of [
      ["o-1", 10],
      ["o-2", 20],
      ["o-3", 30],
    ] as const) {
      await app.commands.placeOrder({ orderId, total });
    }
    await app.runUntilIdle();
    expect(await app.rebuildReadModel("orderSummary", { maxEvents: 1 })).toMatchObject({
      done: false,
    });

    stallNext();
    const other = rebuildReadModel({ registry: doubled, config, name: "orderSummary" });
    await reading;
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 3,
      position: 3,
      done: true,
    });
    release();
    await expect(other).rejects.toBeInstanceOf(RebuildSupersededError);
    expect(await rows()).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 20 },
      { orderId: "o-3", total: 30 },
    ]);
    expect(await app.pendingRebuilds()).toEqual([]);
    await app.stop();
  });

  it("writes nothing once its table took the live one's place, so a rebuild started after keeps its start", async () => {
    mode = "ok";
    const base = memory();
    let first = true;
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reach = (): void => {};
    const committed = new Promise<void>((resolve) => {
      reach = resolve;
    });
    const adapter: Adapter = {
      ...base,
      rebuildReadModel: async <Row extends object>(args: CreateReadModelRebuildArgs) => {
        const rebuild = await base.rebuildReadModel<Row>(args);
        if (!first) return rebuild;
        first = false;
        return {
          ...rebuild,
          commit: async (commit) => {
            await rebuild.commit(commit);
            reach();
            await gate;
          },
        };
      },
    };
    const { app, storage } = await setUp(adapter);
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();

    const rebuilding = app.rebuildReadModel("orderSummary");
    await committed;
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.runUntilIdle();
    expect(await app.rebuildReadModel("orderSummary", { maxEvents: 1 })).toMatchObject({
      done: false,
    });
    const checkpoints = await storage.checkpointStore.list();
    expect(checkpoints).toContainEqual({ subscriber: startedMark("orderSummary"), position: 2 });
    release();
    expect(await rebuilding).toMatchObject({ done: true });
    expect(await storage.checkpointStore.list()).toEqual(checkpoints);
    await app.stop();
  });

  it("holds back a redaction from its start, before its first batch is projected", async () => {
    mode = "ok";
    const { app, storage } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    let held: boolean | undefined;
    holdProjection = async () => {
      holdProjection = undefined;
      held = !rebuildsPassed({
        checkpoints: await storage.checkpointStore.list(),
        name: "orderSummary",
        position: 1,
      });
    };
    await app.rebuildReadModel("orderSummary");
    expect(held).toBe(true);
    await app.stop();
  });

  it("closes the storage it opens for an app's rebuild", async () => {
    mode = "ok";
    const base = memory();
    let open = 0;
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const storage = await base.createStorage();
        open += 1;
        return {
          ...storage,
          close: async () => {
            open -= 1;
            await storage.close();
          },
        };
      },
    };
    const app = await createApp({
      registry,
      config: { storage: adapter, ports: { order: { notifier: "memory" } } },
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    const before = open;
    expect(await app.rebuildReadModel("orderSummary")).toMatchObject({ done: true });
    expect(open).toBe(before);
    await app.stop();
  });

  it("forgets its progress when a projection throws, so the next rebuild starts over", async () => {
    mode = "ok";
    const { app } = await setUp();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 });
    await app.rebuildReadModel("orderSummary", { maxEvents: 1 });

    mode = "throws";
    await expect(app.rebuildReadModel("orderSummary")).rejects.toThrow("projection broken");
    expect(await app.pendingRebuilds()).toEqual([]);
    mode = "ok";
    expect(await app.rebuildReadModel("orderSummary")).toEqual({
      events: 2,
      position: 2,
      done: true,
    });
    await app.stop();
  });

  it("refuses a slice of fewer than one event before opening anything", async () => {
    for (const maxEvents of [0, Number.NaN]) {
      await expect(
        rebuildReadModel({
          registry,
          config: { storage: memory() },
          name: "orderSummary",
          maxEvents,
        }),
      ).rejects.toThrow(`maxEvents must be at least 1, got ${maxEvents}`);
    }
  });

  it("names the read models it knows when asked for one it does not", async () => {
    await expect(
      rebuildReadModel({ registry, config: { storage: memory() }, name: "nope" }),
    ).rejects.toThrow('Unknown read model "nope". The registry has: orderSummary');
    const two = {
      ...registry,
      readModels: { ...registry.readModels, orderTotals: registry.readModels.orderSummary },
    } satisfies HandBuiltRegistry;
    await expect(
      rebuildReadModel({ registry: two, config: { storage: memory() }, name: "nope" }),
    ).rejects.toThrow('Unknown read model "nope". The registry has: orderSummary, orderTotals');
    await expect(
      rebuildReadModel({ registry: writeSide, config: { storage: memory() }, name: "nope" }),
    ).rejects.toThrow('Unknown read model "nope". The registry has: none');
  });

  it("validates the registry before opening anything", async () => {
    const broken = {
      ...registry,
      readModels: {
        orderSummary: {
          ...registry.readModels.orderSummary,
          projections: { order: { orderPlaced: {} as never } },
        },
      },
    };
    await expect(
      rebuildReadModel({ registry: broken, config: { storage: memory() }, name: "orderSummary" }),
    ).rejects.toThrow(
      /Invalid registry:\n {2}readModels\.orderSummary\.projections\.order\.orderPlaced/,
    );
    const older = {
      ...registry,
      aggregates: { order: unstampedOrderAggregateEntry() },
    } as unknown as Registry;
    await expect(
      rebuildReadModel({ registry: older, config: { storage: memory() }, name: "orderSummary" }),
    ).rejects.toThrow(".bounda/ was written by an older bounda generate: run bounda generate");
  });

  it("refuses a storage definition without factories", async () => {
    await expect(
      rebuildReadModel({
        registry,
        config: { storage: { kind: "bounda-adapter", name: "sqlite", options: {} } },
        name: "orderSummary",
      }),
    ).rejects.toThrow('storage "sqlite" is a definition without factories');
  });
});
