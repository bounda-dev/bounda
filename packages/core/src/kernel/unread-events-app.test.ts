import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../adapter/storage/table.ts";
import type { RuntimeConfig } from "../config/types.ts";
import { SchemaAheadError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import type { Registry } from "../modules/registry.ts";
import type { UpcastContext } from "../modules/upcast.ts";
import { type FieldsArgs, fieldBuilder } from "../modules/view.ts";
import { createTestApp, createTestKeys } from "../testing/index.ts";
import { stamped } from "../testing/stamped.ts";
import type { SubscriberLag, UnreadableSubscriberLag } from "./dispatch/dispatcher.ts";
import { PROCESS_EVENTS } from "./process/lifecycle.ts";
import { orderAggregateEntry } from "./test-support.ts";

interface OrderRow {
  readonly orderId: string;
  readonly status: string;
}

const order = orderAggregateEntry();

// What each reaction was handed, as `<reaction> <order>`.
const handled: string[] = [];

const UNREAD = "the upcast cannot read this payment";

type Upcast = (payload: unknown, context: UpcastContext) => unknown;

// `OrderPaid` of `o-1`, which the upcast cannot read: by throwing what it throws, or a
// `SchemaAheadError`, as when it meets what newer code wrote.
const unreadFor =
  (throws: () => unknown): Upcast =>
  (payload, { aggregateId }) => {
    if (aggregateId === "o-1") throw throws();
    return payload;
  };

const statusOf =
  (status: string) =>
  async ({ event, table }: { event: StoredEvent; table: Table<OrderRow> }) => {
    await table.upsert({ orderId: event.aggregateId, status });
  };

const view = {
  fields: ({ f }: FieldsArgs) => ({
    orderId: f.string().primaryKey().notPersonal(),
    status: f.string().notPersonal(),
  }),
};

const note = (reaction: string) => ({
  handler: ({ event }: { event: StoredEvent }) => {
    handled.push(`${reaction} ${event.aggregateId}`);
  },
});

// The process `invoicing` routes `OrderPaid` to its instance with `correlate`, which reads the event.
const invoicing = {
  module: {
    config: ({
      events,
    }: {
      events: { order: Record<"OrderPlaced" | "OrderArchived", string> };
    }) => ({
      startedBy: [events.order.OrderPlaced],
      completedBy: [events.order.OrderArchived],
      timeout: "48h",
    }),
    correlate: ({
      from,
    }: {
      from: { order: Record<"OrderPaid", (correlate: (event: StoredEvent) => string) => unknown> };
    }) => [from.order.OrderPaid((event) => event.aggregateId)],
  },
  handlers: { order: { orderPaid: note("invoicing") } },
};

// The order app: `payments` and the policy `noteOnOrderPaid` take `OrderPaid`, `placements` and
// `noteOnOrderPlaced` only `OrderPlaced`, and the process `fulfilment` both, as `invoicing` does
// when `correlated`. Without an upcast, as the code that wrote `OrderPaid` in its first schema
// version; with one, as the code after it.
const registryOf = (upcast?: Upcast, correlated = false) =>
  stamped({
    aggregates: {
      order: {
        ...order,
        ...(upcast === undefined ? {} : { upcasts: { orderPaid: { upcasts: [upcast] } } }),
        policies: {
          noteOnOrderPlaced: { module: note("placed") },
          noteOnOrderPaid: { module: note("paid") },
        },
        processes: {
          fulfilment: {
            module: {
              config: ({
                events,
              }: {
                events: { order: Record<"OrderPlaced" | "OrderArchived", string> };
              }) => ({
                startedBy: [events.order.OrderPlaced],
                completedBy: [events.order.OrderArchived],
                timeout: "48h",
              }),
            },
            handlers: { order: { orderPaid: note("fulfilment") } },
          },
          ...(correlated ? { invoicing } : {}),
        },
      },
    },
    readModels: {
      payments: {
        view,
        projections: { order: { orderPaid: { project: statusOf("paid") } } },
        queries: {},
      },
      placements: {
        view,
        projections: { order: { orderPlaced: { project: statusOf("placed") } } },
        queries: {},
      },
    },
  } as unknown as Registry);

const ports = { order: { notifier: "silent" } } as const;

interface Store {
  readonly open: () => Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  handled.length = 0;
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  return { open: () => adapter, personalData: {} };
};

// Every deployment opens the file anew; the keys outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-unread-events-"));
  directories.push(directory);
  const file = join(directory, "store.db");
  return {
    open: () => {
      const sqlite = createNodeSqliteAdapter(file);
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    personalData: { ...createTestKeys(), forgetLedger: { store: memory() } },
  };
};

const deploy = async (store: Store, upcast?: Upcast, now?: Date, correlated = false) => {
  const adapter = store.open();
  const deployed = await createTestApp({
    registry: registryOf(upcast, correlated),
    adapter,
    ports,
    ...(now === undefined ? {} : { now }),
    config: {
      runtime: {
        personalData: store.personalData,
        policies: { retry: { strategy: "none" } },
        processes: { retry: { strategy: "none" } },
      },
    },
  });
  stops.push(() => deployed.app.stop());
  return { ...deployed, adapter };
};

type AppOf = Awaited<ReturnType<typeof deploy>>["app"];

const place = (app: AppOf, orderId: string) =>
  app.commands.placeOrder?.({ orderId, total: 3 }) as Promise<unknown>;

const pay = (app: AppOf, orderId: string) =>
  app.commands.payOrder?.({ orderId, method: "card" }) as Promise<unknown>;

const rowsOf = async (adapter: Adapter, readModel: string): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({
      name: readModel,
      fields: view.fields({ f: fieldBuilder }),
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

const lagOf = (
  subscribers: readonly (SubscriberLag | UnreadableSubscriberLag)[],
  subscriber: string,
): SubscriberLag | UnreadableSubscriberLag | undefined =>
  subscribers.find((each) => each.subscriber === subscriber);

// The code that wrote `OrderPaid` in its first schema version placed and paid `o-1` and `o-2`,
// and stopped before any reaction ran; the code deployed after it reads them from the start.
const paidBefore = async (store: Store): Promise<string> => {
  const before = await deploy(store);
  for (const orderId of ["o-1", "o-2"]) await place(before.app, orderId);
  for (const orderId of ["o-1", "o-2"]) await pay(before.app, orderId);
  await before.app.stop();
  const { events } = await (await before.adapter.createStorage()).eventStore.load({
    aggregateType: "order",
    aggregateId: "o-1",
  });
  return events.find(({ type }) => type === "OrderPaid")?.id as string;
};

describe.each([
  ["memory", inMemory],
  ["a SQLite file", onFile],
])("an event the upcast cannot read, on %s", (_name, storeOf) => {
  it("fails each subscriber that takes it on its own way, and only those: the others go on, behind it in the pass too, and the lag reads past it", async () => {
    const store = storeOf();
    const paid = await paidBefore(store);
    const { app, adapter } = await deploy(
      store,
      unreadFor(() => new Error(UNREAD)),
    );

    await app.runUntilIdle();
    await place(app, "o-3");
    await pay(app, "o-3");
    await app.runUntilIdle();

    // The projection that takes it holds there; the one behind it in the pass that does not goes on.
    expect(await rowsOf(adapter, "payments")).toEqual([]);
    expect(await rowsOf(adapter, "placements")).toEqual([
      { orderId: "o-1", status: "placed" },
      { orderId: "o-2", status: "placed" },
      { orderId: "o-3", status: "placed" },
    ]);
    // Each reaction that takes it gives it up on its own; every other event reaches them.
    expect([...handled].sort()).toEqual([
      "fulfilment o-2",
      "fulfilment o-3",
      "paid o-2",
      "paid o-3",
      "placed o-1",
      "placed o-2",
      "placed o-3",
    ]);
    expect(
      [...(await app.deadLetters.list())].sort((a, b) => a.handler.localeCompare(b.handler)),
    ).toMatchObject([
      {
        kind: "process",
        handler: "order.fulfilment",
        eventId: paid,
        instanceId: "o-1",
        errorType: "retriable_exhausted",
        errorMessage: UNREAD,
      },
      {
        kind: "policy",
        handler: "order.noteOnOrderPaid",
        eventId: paid,
        errorType: "retriable_exhausted",
        errorMessage: UNREAD,
      },
    ]);
    const instance = await (await adapter.createStorage()).eventStore.load({
      aggregateType: "process:order.fulfilment",
      aggregateId: "o-1",
    });
    expect(instance.events.map(({ type }) => type)).toEqual([
      PROCESS_EVENTS.started,
      PROCESS_EVENTS.failed,
    ]);
    // The lag reads past it: the projection that takes it says where and why, the others are done.
    const { subscribers } = await app.getLag();
    const payments = lagOf(subscribers, "projection:payments") as SubscriberLag;
    expect(payments).toMatchObject({
      position: 2,
      failing: { position: 3, eventId: paid, eventType: "OrderPaid", errorName: "Error" },
    });
    expect(payments.lag).toBeGreaterThan(0);
    for (const subscriber of ["projection:placements", "policies", "processes"]) {
      expect(lagOf(subscribers, subscriber)).toMatchObject({ lag: 0 });
      expect(lagOf(subscribers, subscriber)?.failing).toBeUndefined();
    }
    expect(await app.subscriberFailures.get("projection:payments")).toMatchObject({
      eventId: paid,
      errorName: "Error",
      errorMessage: UNREAD,
    });
  });

  it("goes through every subscriber that held at it, and through the retry of every letter it left, once code whose upcast reads it runs", async () => {
    const store = storeOf();
    await paidBefore(store);
    const broken = await deploy(
      store,
      unreadFor(() => new Error(UNREAD)),
    );
    await broken.app.runUntilIdle();
    await broken.app.stop();
    const { app, adapter } = await deploy(store, (payload) => payload, broken.clock.now());

    await app.runUntilIdle();
    for (const letter of await app.deadLetters.list()) await app.deadLetters.retry(letter.id);
    await app.runUntilIdle();

    expect(await rowsOf(adapter, "payments")).toEqual([
      { orderId: "o-1", status: "paid" },
      { orderId: "o-2", status: "paid" },
    ]);
    expect(handled.filter((each) => each.endsWith("o-1")).sort()).toEqual([
      "fulfilment o-1",
      "paid o-1",
      "placed o-1",
    ]);
    expect((await app.deadLetters.list()).map(({ status }) => status)).toEqual([
      "retried",
      "retried",
    ]);
    expect((await app.getLag()).maxLag).toBe(0);
  });

  it("holds the processes at it, giving up nothing, when a process finds its instance by reading it, and goes through them in order once code whose upcast reads it runs", async () => {
    const store = storeOf();
    const paid = await paidBefore(store);
    const broken = await deploy(
      store,
      unreadFor(() => new Error(UNREAD)),
      undefined,
      true,
    );

    await broken.app.runUntilIdle();
    await place(broken.app, "o-3");
    await pay(broken.app, "o-3");
    await broken.app.runUntilIdle();

    // No process is handed it, nor anything after it; the policies go on.
    expect([...handled].sort()).toEqual([
      "paid o-2",
      "paid o-3",
      "placed o-1",
      "placed o-2",
      "placed o-3",
    ]);
    expect(await broken.app.deadLetters.list()).toMatchObject([
      { kind: "policy", handler: "order.noteOnOrderPaid", eventId: paid },
    ]);
    const { subscribers } = await broken.app.getLag();
    expect(lagOf(subscribers, "processes")).toMatchObject({
      failing: { position: 3, eventId: paid, eventType: "OrderPaid", errorName: "Error" },
    });
    expect(await broken.app.subscriberFailures.get("processes")).toMatchObject({
      eventId: paid,
      errorMessage: UNREAD,
    });
    await broken.app.stop();
    handled.length = 0;

    const { app } = await deploy(store, (payload) => payload, broken.clock.now(), true);
    await app.runUntilIdle();

    for (const process of ["fulfilment", "invoicing"]) {
      expect(handled.filter((each) => each.startsWith(process))).toEqual(
        ["o-1", "o-2", "o-3"].map((orderId) => `${process} ${orderId}`),
      );
    }
    expect((await app.getLag()).maxLag).toBe(0);
  });

  it("holds every subscriber at it, giving up nothing, when the upcast meets what newer code wrote", async () => {
    const store = storeOf();
    const paid = await paidBefore(store);
    const ahead = () =>
      new SchemaAheadError({
        eventId: paid,
        aggregateType: "order",
        aggregateId: "o-1",
        type: "OrderPaid",
        position: 3,
        schemaVersion: 2,
        known: 2,
      });
    const { app, adapter } = await deploy(store, unreadFor(ahead));

    await app.runUntilIdle();
    await place(app, "o-3");
    await app.runUntilIdle();

    expect(await rowsOf(adapter, "payments")).toEqual([]);
    expect(await rowsOf(adapter, "placements")).toEqual([
      { orderId: "o-1", status: "placed" },
      { orderId: "o-2", status: "placed" },
    ]);
    expect(await app.deadLetters.list()).toEqual([]);
    const { subscribers } = await app.getLag();
    for (const subscriber of ["projection:placements", "policies", "processes"]) {
      expect(lagOf(subscribers, subscriber)).toMatchObject({
        failing: { eventId: paid, errorCode: "SCHEMA_AHEAD" },
      });
    }
  });
});
