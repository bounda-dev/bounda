import { describe, expect, it } from "vitest";
import type { PendingEvent } from "../adapter/storage/event-store.ts";
import type { Table } from "../adapter/storage/table.ts";
import { testDeadLetter } from "../adapter/testing/fixtures.ts";
import { DEFAULT_BACKOFF_BASE_DELAY_MS } from "../config/defaults.ts";
import { ConfigurationError, SchemaAheadError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import type { Registry } from "../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../modules/view.ts";
import { createTestApp } from "../testing/index.ts";
import { stamped } from "../testing/stamped.ts";
import type { SubscriberLag } from "./dispatch/dispatcher.ts";
import { createRecordingLogger, orderAggregateEntry, readPart } from "./test-support.ts";

interface OrderRow {
  readonly orderId: string;
  readonly status: string;
}

const order = orderAggregateEntry();

const statusOf =
  (status: string) =>
  async ({ event, table }: { event: StoredEvent; table: Table<OrderRow> }) => {
    await table.upsert({ orderId: event.aggregateId, status });
  };

// The order app as it runs: it reads `OrderPaid` in its first schema version, archives every order
// placed, and lists every order in a read model.
const registry = stamped({
  aggregates: {
    order: {
      ...order,
      policies: {
        archiveOnOrderPlaced: {
          module: {
            handler: async ({
              event,
              commands,
            }: {
              event: StoredEvent;
              commands: { archiveOrder: (payload: { orderId: string }) => Promise<unknown> };
            }) => {
              await commands.archiveOrder({ orderId: event.aggregateId });
            },
          },
        },
      },
    },
  },
  readModels: {
    orders: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey().notPersonal(),
          status: f.string().notPersonal(),
        }),
      },
      projections: {
        order: {
          orderPlaced: { project: statusOf("placed") },
          orderPaid: { project: statusOf("paid") },
          orderArchived: { project: statusOf("archived") },
        },
      },
      queries: {},
    },
  },
} as unknown as Registry);

// The same app once the code that writes `OrderPaid` in its second schema version is deployed.
const newer = {
  ...registry,
  aggregates: {
    order: {
      ...registry.aggregates.order,
      upcasts: { orderPaid: { upcasts: [(payload: unknown) => payload] } },
    },
  },
} as unknown as Registry;

// Newer still: it writes `OrderPlaced` in its second schema version too.
const newest = {
  ...newer,
  aggregates: {
    order: {
      ...newer.aggregates.order,
      upcasts: {
        orderPlaced: { upcasts: [(payload: unknown) => payload] },
        orderPaid: { upcasts: [(payload: unknown) => payload] },
      },
    },
  },
} as unknown as Registry;

const PAID_AHEAD = "paid-ahead";

// What the newer code writes to `o-ahead`, as an instance running it beside this one does: the
// order placed, in a shape this code reads, and paid, in one it does not.
const written: readonly PendingEvent[] = [
  {
    id: "placed-ahead",
    aggregateType: "order",
    aggregateId: "o-ahead",
    version: 1,
    type: "OrderPlaced",
    payload: { total: 5 },
    timestamp: "2026-01-01T00:00:00.000Z",
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 1, system: false },
    person: null,
  },
  {
    id: PAID_AHEAD,
    aggregateType: "order",
    aggregateId: "o-ahead",
    version: 2,
    type: "OrderPaid",
    payload: { method: "card", reference: "r-1" },
    timestamp: "2026-01-01T00:00:00.000Z",
    metadata: { correlationId: "c", causationId: "c", depth: 0, schemaVersion: 2, system: false },
    person: null,
  },
];

const ports = { order: { notifier: "silent" } } as const;

// One event a batch, so a rebuild projects the event before the one it stops at.
const config = {
  runtime: { dispatcher: { batchSize: 1 }, policies: { retry: { strategy: "none" as const } } },
};

const rowsOf = async (adapter: ReturnType<typeof memory>): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({
      name: "orders",
      fields: { orderId: fieldBuilder.string().primaryKey(), status: fieldBuilder.string() },
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

// An app running this code, and an event newer code wrote after it started.
const started = async () => {
  const adapter = memory();
  const { logger, entries } = createRecordingLogger("omit");
  const { app, clock } = await createTestApp({ registry, adapter, ports, config, logger });
  const raw = await adapter.createStorage();
  await raw.eventStore.append({
    aggregateType: "order",
    aggregateId: "o-ahead",
    expectedVersion: 0,
    events: written,
  });
  return { adapter, app, clock, raw, entries };
};

describe("an app that meets an event newer code wrote", () => {
  it("refuses to start once the catalogue holds a kind of event newer code wrote", async () => {
    const adapter = memory();
    await (await adapter.createStorage()).eventStore.append({
      aggregateType: "order",
      aggregateId: "o-ahead",
      expectedVersion: 0,
      events: written,
    });
    const start = createTestApp({ registry, adapter, ports, config });
    await expect(start).rejects.toThrow(ConfigurationError);
    await expect(createTestApp({ registry, adapter, ports, config })).rejects.toThrow(
      "order.OrderPaid was written in schema version 2, past the 1 this code reads",
    );
  });

  it("rejects a command on its stream with SCHEMA_AHEAD, naming it, and runs any other", async () => {
    const { app } = await started();
    const rejection = app.commands.archiveOrder?.({ orderId: "o-ahead" });
    await expect(rejection).rejects.toBeInstanceOf(SchemaAheadError);
    await expect(rejection).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
      eventId: PAID_AHEAD,
      aggregateType: "order",
      aggregateId: "o-ahead",
      type: "OrderPaid",
      position: 2,
      schemaVersion: 2,
      known: 1,
    });
    await expect(app.commands.placeOrder?.({ orderId: "o-1", total: 3 })).resolves.toMatchObject({
      version: 1,
    });
    await app.stop();
  });

  it("holds every subscriber at it, and a reaction and a scheduled command that read it, giving up none, until the code that reads it runs them all", async () => {
    const { adapter, app, clock, raw, entries } = await started();
    await app.commands.placeOrder?.({ orderId: "o-1", total: 3 });
    await app.commands.archiveOrder?.({ orderId: "o-ahead" }, { delay: "1h" });
    await app.runUntilIdle();
    clock.advance(60 * 60_000);
    await app.runUntilIdle();

    // The read model stops before the event, and says where and why.
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-ahead", status: "placed" }]);
    const lag = await app.getLag();
    const projection = readPart<SubscriberLag>(
      lag.subscribers.find(({ subscriber }) => subscriber.startsWith("projection:")) ?? {
        subscriber: "none",
        position: 0,
        lag: 0,
      },
    );
    expect(projection).toMatchObject({
      position: 1,
      lag: 2,
      failing: {
        position: 2,
        eventId: PAID_AHEAD,
        eventType: "OrderPaid",
        errorCode: "SCHEMA_AHEAD",
      },
    });
    // Nothing is given up for it, although the reactions retry nothing.
    expect(await app.deadLetters.list()).toEqual([]);
    // The scheduled command waits the dispatcher's first back-off, its attempts untouched.
    const executeAt = new Date(clock.now().getTime() + DEFAULT_BACKOFF_BASE_DELAY_MS);
    expect(await raw.scheduler.list()).toMatchObject([
      { command: { type: "ArchiveOrder" }, attempts: 0, executeAt: executeAt.toISOString() },
    ]);
    expect(entries).toContainEqual({
      level: "warn",
      message: "scheduled command waits for code that knows what newer code wrote",
      fields: expect.objectContaining({
        command: "ArchiveOrder",
        dedupeKey: expect.any(String),
        executeAt: executeAt.toISOString(),
        errorName: "SchemaAheadError",
        errorCode: "SCHEMA_AHEAD",
      }),
    });
    // A rebuild stops at it too, keeping the live table.
    await expect(app.rebuildReadModel("orders")).rejects.toMatchObject({ code: "SCHEMA_AHEAD" });
    expect(await app.pendingRebuilds()).toEqual(["orders"]);
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-ahead", status: "placed" }]);
    await app.stop();

    // The newer code is deployed: everything goes through, nothing lost.
    const deployed = await createTestApp({
      registry: newer,
      adapter,
      ports,
      config,
      now: clock.now(),
    });
    deployed.clock.advance(60 * 60_000);
    await deployed.app.runUntilIdle();
    expect(await rowsOf(adapter)).toEqual([
      { orderId: "o-1", status: "archived" },
      { orderId: "o-ahead", status: "archived" },
    ]);
    expect(await deployed.app.deadLetters.list()).toEqual([]);
    expect(await raw.scheduler.list()).toEqual([]);
    expect((await deployed.app.getLag()).maxLag).toBe(0);
    // The rebuild goes on from where it stopped, past the first event.
    const rebuilt = await deployed.app.rebuildReadModel("orders");
    expect(rebuilt).toMatchObject({ done: true, position: await raw.eventStore.lastPosition() });
    expect(rebuilt.events).toBe(rebuilt.position - 1);
    await deployed.app.stop();
  });

  it("rejects a manual retry of a dead letter whose command reads an event newer code wrote, leaving it failed, until that code retries it", async () => {
    const { adapter, app, clock, raw } = await started();
    // A scheduled payment given up while the order was not placed yet.
    const id = "letter-late";
    await raw.deadLetterStore.add({
      ...testDeadLetter(id),
      kind: "scheduled",
      handler: "PayOrder",
      eventId: `command:${id}`,
      eventType: "PayOrder",
      aggregateId: "o-late",
      errorName: "DomainError",
      errorCode: "DOMAIN_ERROR",
      payload: { orderId: "o-late", method: "card" },
    });
    // The newer code places the order, in a shape this code does not read.
    await raw.eventStore.append({
      aggregateType: "order",
      aggregateId: "o-late",
      expectedVersion: 0,
      events: [
        {
          ...(written[0] as PendingEvent),
          id: "placed-late",
          aggregateId: "o-late",
          metadata: { ...(written[0] as PendingEvent).metadata, schemaVersion: 2 },
        },
      ],
    });
    await expect(app.deadLetters.retry(id)).rejects.toMatchObject({
      code: "SCHEMA_AHEAD",
      eventId: "placed-late",
    });
    expect(await app.deadLetters.get(id)).toMatchObject({ status: "failed" });
    await app.stop();

    const deployed = await createTestApp({
      registry: newest,
      adapter,
      ports,
      config,
      now: clock.now(),
    });
    await deployed.app.deadLetters.retry(id);
    expect(await deployed.app.deadLetters.get(id)).toMatchObject({ status: "retried" });
    expect(
      (await raw.eventStore.load({ aggregateType: "order", aggregateId: "o-late" })).events.map(
        ({ type }) => type,
      ),
    ).toEqual(["OrderPlaced", "OrderPaid"]);
    await deployed.app.stop();
  });

  it("aborts a tenant's export at an event newer code wrote, handing out no end", async () => {
    const { app } = await started();
    await app.freezeTenant("default");
    const kinds: string[] = [];
    const reading = (async () => {
      for await (const part of await app.exportTenant("default")) kinds.push(part.kind);
    })();
    await expect(reading).rejects.toMatchObject({ code: "SCHEMA_AHEAD", eventId: PAID_AHEAD });
    expect(kinds).not.toContain("end");
    await app.stop();
  });
});
