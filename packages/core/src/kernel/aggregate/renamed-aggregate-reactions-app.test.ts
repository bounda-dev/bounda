import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { createFixedClock, type FixedClock } from "../../contracts/clock.ts";
import type { DispatchOptions, StoredDispatch } from "../../contracts/command.ts";
import { NotFoundError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";
import { DELAYED_POLICY_COMMAND } from "../policy/delayed.ts";
import { POLICIES_SUBSCRIBER } from "../policy/runner.ts";

const START = new Date("2026-06-01T00:00:00.000Z");
const MINUTE_MS = 60_000;

// What each policy ran for, `notify:OrderPaid:purchase:o-1`.
const ran: string[] = [];
const failing = { charge: false };

afterEach(() => {
  ran.length = 0;
  failing.charge = false;
});

interface HandlerArgs {
  readonly event: StoredEvent;
  readonly command: { readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

interface OrderRow {
  readonly orderId: string;
  readonly total: number;
}

const recording = (label: string) => ({
  handler: ({ event }: HandlerArgs) => {
    ran.push(`${label}:${event.type}:${event.aggregateType}:${event.aggregateId}`);
  },
});

const view = {
  fields: ({ f }: FieldsArgs) => ({
    orderId: f.string().primaryKey().notPersonal(),
    total: f.number().notPersonal(),
  }),
  holdsPersonalData: false as const,
};

// The app with its order aggregate under `name`: its own policies react at once, later and with a
// failure while `failing.charge`, and the customer's react to its orders being placed.
const registryOf = (name: string, formerly: readonly string[] = []) =>
  stamped({
    aggregates: {
      [name]: {
        state: {
          initialState: { status: "new" },
          ...(formerly.length === 0 ? {} : { aggregateId: "orderId", formerly }),
        },
        events: {
          orderPlaced: {
            payload: ({ z, notPersonal }: EventPayloadArgs) =>
              z.object({ total: notPersonal(z.number()) }),
            begin: () => ({ status: "placed" }),
          },
          orderPaid: { evolve: () => ({ status: "paid" }) },
        },
        commands: {
          placeOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ orderId: notPersonal(z.string()), total: notPersonal(z.number()) }),
              handler: ({ command, events }: HandlerArgs) => [
                events.orderPlaced?.({ total: command.payload.total }),
              ],
            },
          },
          payOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ orderId: notPersonal(z.string()) }),
              handler: ({ events }: HandlerArgs) => [events.orderPaid?.()],
            },
          },
        },
        policies: {
          notifyOnOrderPaid: { module: recording("notify") },
          remindOnOrderPlaced: { module: { ...recording("remind"), delay: "1m" } },
          chargeOnOrderPaid: {
            module: {
              handler: (args: HandlerArgs) => {
                if (failing.charge) throw new Error("declined");
                recording("charge").handler(args);
              },
            },
          },
        },
        processes: {},
      },
      customer: {
        state: { initialState: {} },
        events: { customerRegistered: { begin: () => ({}) } },
        commands: {},
        policies: {
          [`${name}GreetOnOrderPlaced`]: {
            module: recording("greet"),
            source: name,
            key: "greetOnOrderPlaced",
          },
        },
        processes: {},
      },
    },
    readModels: {
      orders: {
        view,
        projections: {
          [name]: {
            orderPlaced: {
              project: async ({ event, table }: { event: StoredEvent; table: Table<OrderRow> }) => {
                const { total } = event.payload as { total: number };
                await table.upsert({ orderId: event.aggregateId, total });
              },
            },
          },
        },
        queries: {},
      },
    },
  } as unknown as Registry);

const before = registryOf("order");
const after = registryOf("purchase", ["order"]);

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): (() => Adapter) => {
  const adapter = memory();
  return () => adapter;
};

const onFile = (): (() => Adapter) => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-renamed-reactions-"));
  directories.push(directory);
  return () => {
    const sqlite = createNodeSqliteAdapter(join(directory, "store.db"));
    databases.push(sqlite.db);
    return sqlite.adapter;
  };
};

let starts = 0;

interface Started {
  readonly app: BoundaApp<Registry>;
  readonly adapter: Adapter;
  readonly clock: FixedClock;
}

const start = async (open: () => Adapter, registry: Registry, at = START): Promise<Started> => {
  starts += 1;
  const adapter = open();
  const clock = createFixedClock(at);
  const app = await createApp<Registry>({
    registry,
    config: { storage: adapter, runtime: { policies: { retry: { strategy: "none" } } } },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: silentLogger,
  });
  stops.push(() => app.stop());
  return { app, adapter, clock };
};

const command = (
  app: BoundaApp<Registry>,
  type: string,
  payload: object,
  options?: DispatchOptions,
): Promise<StoredDispatch> =>
  (
    app.commands as Record<
      string,
      (payload: object, options?: DispatchOptions) => Promise<StoredDispatch>
    >
  )[type]?.(payload, options) as Promise<StoredDispatch>;

const rowsOf = async (adapter: Adapter): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({
      name: "orders",
      fields: view.fields({ f: fieldBuilder }),
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("the reactions to an aggregate that was renamed, on %s", (_name, storeOf) => {
  it("run no policy again, its own or another aggregate's, for an event delivered again, and run a delayed one once", async () => {
    const open = storeOf();
    const old = await start(open, before);
    await command(old.app, "placeOrder", { orderId: "o-1", total: 10 });
    await command(old.app, "payOrder", { orderId: "o-1" });
    await old.app.runUntilIdle();
    await old.app.stop();
    expect([...ran].sort()).toEqual([
      "charge:OrderPaid:order:o-1",
      "greet:OrderPlaced:order:o-1",
      "notify:OrderPaid:order:o-1",
    ]);
    // Delivered again from the start, as a restore of the checkpoints or a crash before one
    // commits would.
    await (await old.adapter.createStorage()).checkpointStore.set(POLICIES_SUBSCRIBER, 0);
    ran.length = 0;

    const renamed = await start(open, after);
    await renamed.app.runUntilIdle();
    expect(ran).toEqual([]);
    const delayed = (await (await renamed.adapter.createStorage()).scheduler.list()).filter(
      (entry) => entry.command.type === DELAYED_POLICY_COMMAND,
    );
    expect(delayed.map(({ dedupeKey }) => dedupeKey.split(":").slice(0, 2).join(":"))).toEqual([
      "policy:order.remindOnOrderPlaced",
    ]);
    renamed.clock.advance(MINUTE_MS);
    await renamed.app.runUntilIdle();
    expect(ran).toEqual(["remind:OrderPlaced:purchase:o-1"]);
  });

  it("hands out the dead letters of the code before under the names they have now, finds them by those, and retries them", async () => {
    const open = storeOf();
    failing.charge = true;
    const old = await start(open, before);
    await command(old.app, "placeOrder", { orderId: "o-1", total: 10 });
    await command(old.app, "payOrder", { orderId: "o-1" });
    await old.app.runUntilIdle();
    await old.app.stop();

    const renamed = await start(open, after);
    await command(renamed.app, "placeOrder", { orderId: "o-2", total: 7 });
    await command(renamed.app, "payOrder", { orderId: "o-2" });
    await renamed.app.runUntilIdle();
    const raw = await (await renamed.adapter.createStorage()).deadLetterStore.list();
    expect(raw.map(({ handler, aggregateType }) => `${handler}@${aggregateType}`)).toEqual([
      "order.chargeOnOrderPaid@order",
      "order.chargeOnOrderPaid@order",
    ]);
    const letters = [
      ...(await renamed.app.deadLetters.list({ handler: "purchase.chargeOnOrderPaid" })),
    ].sort((a, b) => a.aggregateId.localeCompare(b.aggregateId));
    expect(
      letters.map(({ handler, aggregateType, aggregateId, eventType }) => ({
        handler,
        aggregateType,
        aggregateId,
        eventType,
      })),
    ).toEqual([
      {
        handler: "purchase.chargeOnOrderPaid",
        aggregateType: "purchase",
        aggregateId: "o-1",
        eventType: "OrderPaid",
      },
      {
        handler: "purchase.chargeOnOrderPaid",
        aggregateType: "purchase",
        aggregateId: "o-2",
        eventType: "OrderPaid",
      },
    ]);
    expect(await renamed.app.deadLetters.count({ handler: "purchase.chargeOnOrderPaid" })).toBe(2);
    failing.charge = false;
    ran.length = 0;
    const [first] = letters;
    const retried = await renamed.app.deadLetters.retry(first?.id ?? "");
    expect(retried).toMatchObject({ status: "retried", handler: "purchase.chargeOnOrderPaid" });
    expect(ran).toEqual(["charge:OrderPaid:purchase:o-1"]);
  });

  it("names the aggregate as it is now in the retry of a letter the code before filed whose event is gone", async () => {
    const open = storeOf();
    const renamed = await start(open, after);
    await (await renamed.adapter.createStorage()).deadLetterStore.add({
      id: "gone",
      kind: "policy",
      handler: "order.chargeOnOrderPaid",
      eventId: "missing-event",
      eventType: "OrderPaid",
      aggregateType: "order",
      aggregateId: "o-1",
      errorType: "terminal",
      person: null,
      errorName: "Error",
      errorMessage: "declined",
      attempts: 1,
      firstFailedAt: START.toISOString(),
      lastFailedAt: START.toISOString(),
    });
    await expect(renamed.app.deadLetters.retry("gone")).rejects.toThrow(
      new NotFoundError("Event missing-event of purchase:o-1 not found"),
    );
  });

  it("hands out a delayed run the code before scheduled under the names of now in the tenant's export", async () => {
    const open = storeOf();
    const old = await start(open, before);
    await command(old.app, "placeOrder", { orderId: "o-1", total: 10 });
    await old.app.runUntilIdle();
    await old.app.stop();

    const renamed = await start(open, after);
    await renamed.app.freezeTenant("default");
    const runs: unknown[] = [];
    for await (const part of await renamed.app.exportTenant("default")) {
      if (part.kind === "scheduledCommand") runs.push(part.scheduledCommand);
    }
    expect(runs).toMatchObject([
      {
        type: DELAYED_POLICY_COMMAND,
        payload: {
          policy: "purchase.remindOnOrderPlaced",
          eventType: "OrderPlaced",
          aggregateType: "purchase",
        },
      },
    ]);
  });

  it("catches the read models up through a dispatch the code before returned, and answers a repeated command under the name it has now", async () => {
    const open = storeOf();
    const old = await start(open, before);
    const placed = await command(old.app, "placeOrder", { orderId: "o-1", total: 10 });
    const remembered = await command(
      old.app,
      "placeOrder",
      { orderId: "o-2", total: 7 },
      { idempotencyKey: "k-1" },
    );
    await old.app.stop();
    expect(placed.aggregateType).toBe("order");

    const renamed = await start(open, after);
    await renamed.app.catchUpReadModels({ through: placed });
    expect(await rowsOf(renamed.adapter)).toEqual([
      { orderId: "o-1", total: 10 },
      { orderId: "o-2", total: 7 },
    ]);
    const answered = await command(
      renamed.app,
      "placeOrder",
      { orderId: "o-2", total: 7 },
      { idempotencyKey: "k-1" },
    );
    expect(answered).toEqual({ ...remembered, aggregateType: "purchase" });
  });
});
