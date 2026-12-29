import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { Adapter, CreateReadModelArgs } from "../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../adapter/storage/table.ts";
import { createFixedClock } from "../contracts/clock.ts";
import { ConfigurationError, DomainError } from "../contracts/errors.ts";
import { createSequentialIdGenerator } from "../contracts/ids.ts";
import { memory } from "../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs, PayloadArgs } from "../modules/payload.ts";
import type { CreateArgs } from "../modules/port.ts";
import type { Registry } from "../modules/registry.ts";
import type { FieldsArgs } from "../modules/view.ts";
import { createTestApp } from "../testing/index.ts";
import { type HandBuiltRegistry, stamped } from "../testing/stamped.ts";
import { createApp } from "./app.ts";
import { DEFAULT_TENANT } from "./personal-data/tenant-keys.ts";
import { PROCESS_EVENTS } from "./process/lifecycle.ts";
import { redactedFromMark } from "./projection/runner.ts";
import { openedMark } from "./read-model/newer-table.ts";
import { readYourWrites } from "./read-your-writes.ts";
import { unreadableParts } from "./status.ts";
import {
  createRecordingLogger,
  eventually,
  lagIn,
  type OrderProcessConfigArgs,
  orderAggregateEntry,
  readPart,
  sentMessages,
} from "./test-support.ts";

interface Row {
  readonly orderId: string;
  readonly status: string;
  readonly total: number;
}

const registry = stamped({
  aggregates: {
    order: {
      ...orderAggregateEntry(),
      policies: {
        archiveOnOrderPaid: {
          module: {
            handler: async ({
              event,
              commands,
            }: {
              event: { aggregateId: string };
              commands: { archiveOrder: (payload: { orderId: string }) => Promise<unknown> };
            }) => {
              await commands.archiveOrder({ orderId: event.aggregateId });
            },
          },
        },
      },
      processes: {
        orderPayment: {
          module: {
            config: ({
              events,
            }: OrderProcessConfigArgs<"OrderPlaced" | "OrderPaid" | "OrderArchived">) => ({
              startedBy: [events.order.OrderPlaced],
              completedBy: [events.order.OrderPaid],
              timeout: "1h",
            }),
          },
          handlers: {},
          deadlines: {
            timeout: {
              handler: async ({
                aggregateId,
                commands,
              }: {
                aggregateId: string;
                commands: { archiveOrder: (payload: { orderId: string }) => Promise<unknown> };
              }) => {
                await commands.archiveOrder({ orderId: aggregateId });
                return {};
              },
            },
          },
        },
      },
    },
  },
  readModels: {
    orderSummary: {
      view: {
        fields: ({ f }: FieldsArgs) => ({
          orderId: f.string().primaryKey().notPersonal(),
          status: f.string().notPersonal(),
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
              await table.upsert({
                orderId: event.aggregateId,
                status: "placed",
                total: event.payload.total,
              });
            },
          },
          orderPaid: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string };
              table: Table<Row>;
            }) => {
              await table.update({ orderId: event.aggregateId }, { status: "paid" });
            },
          },
        },
      },
      queries: {
        getOrder: {
          payload: ({ z }: PayloadArgs) => z.object({ orderId: z.string() }),
          repository: ({ orderId, table }: { orderId: string; table: Table<Row> }) =>
            table.findOne({ orderId }),
          handler: ({ repositoryData }: { repositoryData: Row | null }) => repositoryData,
        },
      },
    },
  },
} as const satisfies HandBuiltRegistry);

interface CountingAdapter {
  readonly adapter: Adapter;
  readonly closes: () => { readonly storage: number; readonly readModels: number };
}

const countingAdapter = (): CountingAdapter => {
  const base = memory();
  let storage = 0;
  let readModels = 0;
  return {
    adapter: {
      ...base,
      createStorage: async () => {
        const ports = await base.createStorage();
        return {
          ...ports,
          close: async () => {
            await ports.close();
            storage += 1;
          },
        };
      },
      createReadModel: async <Row extends object>(args: CreateReadModelArgs) => {
        const ports = await base.createReadModel<Row>(args);
        return {
          ...ports,
          close: async () => {
            await ports.close();
            readModels += 1;
          },
        };
      },
    },
    closes: () => ({ storage, readModels }),
  };
};

const start = async (role: "web" | "worker" | "all" = "all", storage: Adapter = memory()) => {
  sentMessages.length = 0;
  const clock = createFixedClock();
  const app = await createApp({
    registry,
    config: {
      storage,
      runtime: { role },
      ports: { order: { notifier: "memory" } },
    },
    ids: createSequentialIdGenerator(),
    clock,
  });
  return { app, clock };
};

describe("createApp", () => {
  it("runs a command through projections, policies and processes to a query result", async () => {
    const { app } = await start();
    const placed = await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    expect(placed).toMatchObject({ scheduled: false, version: 1 });
    await app.commands.payOrder({ orderId: "o-1", method: "card" });
    await app.runUntilIdle();

    expect(await app.queries.getOrder({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "paid",
      total: 42,
    });
    expect(sentMessages).toEqual(["placed o-1 v0"]);
    expect((await app.getLag()).maxLag).toBe(0);
    const refused = app.commands.placeOrder({ orderId: "o-1", total: 1 });
    await expect(refused).rejects.toBeInstanceOf(DomainError);
    await expect(refused).rejects.toMatchObject({
      rejected: "AlreadyPlaced",
      message: "Order already placed",
    });
    await app.stop();
  });

  it("reads its global stream by position, the lifecycle events of its processes included", async () => {
    const { app } = await start();
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    await app.commands.payOrder({ orderId: "o-1", method: "card" });
    await app.runUntilIdle();

    const events = await app.events.read();
    expect(events.map((event) => [event.position, event.aggregateType, event.type])).toEqual([
      [1, "order", "OrderPlaced"],
      [2, "order", "OrderPaid"],
      [3, "order", "OrderArchived"],
      [4, "process:order.orderPayment", "ProcessStarted"],
      [5, "process:order.orderPayment", "ProcessCompleted"],
    ]);
    const [placed, , , started] = events;
    expect(placed).toMatchObject({
      aggregateId: "o-1",
      version: 1,
      payload: { total: 42 },
      metadata: { schemaVersion: 1, system: false },
    });
    expect(placed?.metadata.commandId).toEqual(expect.any(String));
    expect(started).toMatchObject({
      aggregateId: "o-1",
      metadata: {
        correlationId: placed?.metadata.correlationId,
        causationId: placed?.id,
        system: true,
      },
    });
    expect(started?.metadata.commandId).toBeUndefined();
    expect(await app.events.read({ after: 2, limit: 2 })).toEqual(events.slice(2, 4));
    await app.stop();
  });

  it("reports the rejections of the commands its reactions dispatched from runUntilIdle", async () => {
    const app = await createApp({
      registry: stamped({
        aggregates: {
          order: {
            ...orderAggregateEntry(),
            policies: {
              placeAgainOnOrderPlaced: {
                module: {
                  handler: async ({
                    event,
                    commands,
                  }: {
                    readonly event: { readonly aggregateId: string };
                    readonly commands: Record<string, (payload: unknown) => Promise<unknown>>;
                  }) => {
                    await commands.placeOrder?.({ orderId: event.aggregateId, total: 1 });
                  },
                },
              },
            },
          },
        },
        readModels: {},
      }),
      config: { storage: memory(), ports: { order: { notifier: "memory" } } },
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });

    const first = await app.runUntilIdle();
    expect(first).toEqual({
      idle: true,
      rejections: [
        {
          type: "PlaceOrder",
          rejected: "AlreadyPlaced",
          message: "Order already placed",
          aggregateType: "order",
          aggregateId: "o-1",
        },
      ],
    });
    expect((await app.deadLetters.list()).length).toBe(0);
    // What a later run rejects is its own, and reaches no earlier result.
    await app.commands.placeOrder({ orderId: "o-2", total: 1 });
    expect((await app.runUntilIdle()).rejections).toHaveLength(1);
    expect(first.rejections).toHaveLength(1);
    await app.stop();
  });

  it("reports a rejection once from a reaction that is retried, from the attempt that commits", async () => {
    let attempts = 0;
    const { app } = await createTestApp({
      registry: stamped({
        aggregates: {
          order: {
            ...orderAggregateEntry(),
            policies: {
              placeAgainOnOrderPlaced: {
                module: {
                  handler: async ({
                    event,
                    commands,
                  }: {
                    readonly event: { readonly aggregateId: string };
                    readonly commands: Record<string, (payload: unknown) => Promise<unknown>>;
                  }) => {
                    await commands.placeOrder?.({ orderId: event.aggregateId, total: 1 });
                    attempts += 1;
                    if (attempts === 1) throw new Error("gateway down");
                  },
                },
              },
            },
          },
        },
        readModels: {},
      }),
      ports: { order: { notifier: "memory" } },
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });

    const { rejections } = await app.runUntilIdle();
    expect(attempts).toBe(2);
    expect(rejections).toMatchObject([{ type: "PlaceOrder", rejected: "AlreadyPlaced" }]);
    expect(rejections).toHaveLength(1);
    await app.stop();
  });

  it("runs on, rejections included, with a logger that throws", async () => {
    const failing = (): void => {
      throw new Error("log sink is down");
    };
    const app = await createApp({
      registry,
      config: { storage: memory(), ports: { order: { notifier: "memory" } } },
      logger: { debug: failing, info: failing, warn: failing, error: failing },
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    await expect(app.commands.placeOrder({ orderId: "o-1", total: 1 })).rejects.toMatchObject({
      rejected: "AlreadyPlaced",
    });
    expect(await app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
    await app.stop();
  });

  it("stops after maxPasses rounds and says whether it reached idle", async () => {
    const { app } = await start();
    expect(await app.runUntilIdle()).toEqual({ idle: true, rejections: [] });
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    await app.commands.payOrder({ orderId: "o-1", method: "card" });
    expect(await app.runUntilIdle({ maxPasses: 0 })).toEqual({ idle: false, rejections: [] });
    expect(await app.runUntilIdle({ maxPasses: 1 })).toEqual({ idle: false, rejections: [] });
    expect(await app.runUntilIdle({ maxPasses: 50 })).toEqual({ idle: true, rejections: [] });
    expect((await app.getLag()).maxLag).toBe(0);
    expect(await app.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "paid" });
    await app.stop();
  });

  it("says nothing is due in an app that holds no personal data and has no keys", async () => {
    const { ephemeralKeys: _, ...keyless } = memory();
    const app = await createApp({
      registry: { aggregates: {}, readModels: {} },
      config: { storage: keyless },
      clock: createFixedClock(),
    });
    expect(await app.nextDueAt()).toBeNull();
    expect((await app.status()).keyRotation).toBeNull();
    await app.restored();
    await app.stop();
  });

  it("says when the next scheduled command or process time-out is due", async () => {
    const { app, clock } = await start();
    expect(await app.nextDueAt()).toBeNull();
    await app.commands.archiveOrder({ orderId: "o-9" }, { delay: "10m" });
    expect(await app.nextDueAt()).toEqual(new Date(clock.now().getTime() + 600_000));
    clock.advance(600_000);
    await app.runUntilIdle();
    expect(await app.nextDueAt()).toBeNull();
    await app.stop();
  });

  it("runs due scheduled commands and process time-outs inside runUntilIdle", async () => {
    const { app, clock } = await start();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.runUntilIdle();
    expect(await app.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "placed" });

    clock.advance(3_600_000);
    await app.runUntilIdle();
    const lag = await app.getLag();
    expect(lag.maxLag).toBe(0);
    expect(lag.subscribers.map((entry) => entry.subscriber).sort()).toEqual([
      "policies",
      "processes",
      "projection:orderSummary",
    ]);
    await app.stop();
  });

  it("catches up the read models without running policies, processes or the schedule", async () => {
    const { app } = await start("web");
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.payOrder({ orderId: "o-1", method: "card" });
    await app.catchUpReadModels();

    expect(await app.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "paid" });
    const lag = await app.getLag();
    const lagOf = (subscriber: string) =>
      lagIn(lag.subscribers.find((entry) => entry.subscriber === subscriber));
    expect(lagOf("projection:orderSummary")).toBe(0);
    expect(lagOf("policies")).toBe(2);
    expect(lagOf("processes")).toBe(2);
    await app.stop();
  });

  it("reads its own writes through readYourWrites, leaving the rest to the background", async () => {
    const { app } = await start("web");
    const catchUps = vi.fn(app.catchUpReadModels);
    const spied: typeof app = { ...app, catchUpReadModels: catchUps };
    const fresh = readYourWrites(spied);
    const placed = await fresh.commands.placeOrder({ orderId: "o-1", total: 10 });
    expect(placed).toMatchObject({ scheduled: false, version: 1 });
    await fresh.commands.payOrder({ orderId: "o-1", method: "card" });
    expect(await fresh.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "paid" });

    await fresh.commands.placeOrder({ orderId: "o-2", total: 20 });
    const scheduled = await fresh.commands.payOrder(
      { orderId: "o-2", method: "card" },
      { delay: "1h" },
    );
    expect(scheduled).toMatchObject({ scheduled: true });
    expect(await fresh.queries.getOrder({ orderId: "o-2" })).toMatchObject({ status: "placed" });
    expect(catchUps.mock.calls.map(([args]) => args?.through?.scheduled)).toEqual([
      false,
      false,
      false,
      true,
    ]);

    expect((await fresh.getLag()).maxLag).toBeGreaterThan(0);
    await fresh.runUntilIdle();
    expect((await fresh.getLag()).maxLag).toBe(0);
    expect(fresh.role).toBe("web");
    await fresh.stop();
  });

  it("answers a command dispatched again under its idempotency key as the first time, read models included", async () => {
    const { app } = await start("web");
    const fresh = readYourWrites(app);
    const payload = { orderId: "o-1", total: 10 };
    const placed = await fresh.commands.placeOrder(payload, { idempotencyKey: "req-1" });
    expect(placed).toMatchObject({ version: 1, position: 1 });
    expect(await fresh.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "placed" });
    expect(await fresh.commands.placeOrder(payload, { idempotencyKey: "req-1" })).toEqual(placed);
    await expect(
      fresh.commands.placeOrder({ orderId: "o-1", total: 11 }, { idempotencyKey: "req-1" }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_CONFLICT" });
    expect(sentMessages).toEqual(["placed o-1 v0"]);
    expect((await app.events.read()).map((event) => event.position)).toEqual([1]);
    await fresh.stop();
  });

  it("starts no background work in the web role but its watch for a restore, and still serves commands and queries", async () => {
    const { app, clock } = await start("web");
    expect(app.role).toBe("web");
    app.start();
    app.start();
    expect(clock.pending()).toBe(1);
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    clock.advance(1_000);
    expect(await app.queries.getOrder({ orderId: "o-1" })).toBeNull();
    await app.runUntilIdle();
    expect(await app.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "placed" });
    await app.stop();
  });

  it("polls the stream and the schedule in the background in the worker role", async () => {
    const { app, clock } = await start("worker");
    app.start();
    await app.commands.placeOrder({ orderId: "o-1", total: 10 });
    await app.commands.placeOrder({ orderId: "o-2", total: 20 }, { delay: 0 });
    expect(await app.queries.getOrder({ orderId: "o-2" })).toBeNull();
    clock.advance(app.config.runtime.dispatcher.pollIntervalMs);
    await eventually(async () => {
      expect(await app.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "placed" });
      expect(await app.queries.getOrder({ orderId: "o-2" })).toMatchObject({ status: "placed" });
    });
    await app.stop();
  });

  it("stops background work, closes storage and read models once, and never restarts", async () => {
    const { adapter, closes } = countingAdapter();
    const { app, clock } = await start("all", adapter);
    app.start();
    app.start();
    expect(clock.pending()).toBe(2);
    await app.stop();
    expect(clock.pending()).toBe(0);
    expect(closes()).toEqual({ storage: 1, readModels: 1 });
    await app.stop();
    app.start();
    expect(clock.pending()).toBe(0);
    expect(closes()).toEqual({ storage: 1, readModels: 1 });
  });

  it("makes a stop called while another is under way wait for it to finish", async () => {
    const { adapter, closes } = countingAdapter();
    const { app } = await start("all", adapter);
    app.start();
    const first = app.stop();
    const closedWhenTheSecondReturned = await app.stop().then(() => closes());
    await first;
    expect(closedWhenTheSecondReturned).toEqual({ storage: 1, readModels: 1 });
  });

  it("closes nothing before the background pass under way has ended", async () => {
    const { adapter, closes } = countingAdapter();
    const held = Promise.withResolvers<void>();
    let waiting = false;
    const clock = createFixedClock();
    const app = await createApp({
      registry: stamped({
        aggregates: {
          order: {
            ...orderAggregateEntry(),
            policies: {
              holdOnOrderPlaced: {
                module: {
                  handler: async () => {
                    waiting = true;
                    await held.promise;
                  },
                },
              },
            },
          },
        },
        readModels: {},
      }),
      config: { storage: adapter, ports: { order: { notifier: "memory" } } },
      clock,
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    app.start();
    await eventually(() => {
      clock.advance(1_000);
      expect(waiting).toBe(true);
    });
    const stopping = app.stop();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(closes()).toEqual({ storage: 0, readModels: 0 });
    held.resolve();
    await stopping;
    expect(closes().storage).toBe(1);
  });

  it("validates the registry and requires a real adapter", async () => {
    await expect(
      createApp({
        registry: stamped({
          aggregates: {
            order: { events: { broken: {} as never }, commands: {}, policies: {}, processes: {} },
          },
          readModels: {},
        }),
        config: { storage: memory() },
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(
      createApp({
        registry: { aggregates: {}, readModels: {} },
        config: { storage: { kind: "bounda-adapter", name: "sqlite", options: {} } },
      }),
    ).rejects.toThrow(
      new ConfigurationError(
        `storage "sqlite" is a definition without factories. Import the adapter package's factory.`,
      ),
    );
  });

  it("logs that it was created, with its role, aggregates and read models", async () => {
    const { logger, entries } = createRecordingLogger();
    const app = await createApp({
      registry,
      config: {
        storage: memory(),
        ports: { order: { notifier: "memory" } },
        runtime: { role: "web" },
      },
      logger,
    });
    expect(entries.filter(({ message }) => message === "bounda app created")).toEqual([
      {
        level: "info",
        message: "bounda app created",
        fields: { role: "web", aggregates: ["order"], readModels: ["orderSummary"] },
      },
    ]);
    await app.stop();
  });

  it("refuses a registry an older bounda generate wrote, and starts it once stamped", async () => {
    const older = {
      aggregates: {
        tally: {
          events: { counted: { evolve: ({ state }: { state: object }) => state } },
          commands: {},
          policies: {},
          processes: {},
        },
      },
      readModels: {},
    } as unknown as Registry;
    await expect(createApp({ registry: older, config: { storage: memory() } })).rejects.toThrow(
      new ConfigurationError(
        ".bounda/ was written by an older bounda generate: run bounda generate",
      ),
    );
    const app = await createApp({ registry: stamped(older), config: { storage: memory() } });
    await app.stop();
  });

  it("refuses a policy and a process of one aggregate that share a name", async () => {
    const { order } = registry.aggregates;
    await expect(
      createApp({
        registry: {
          ...registry,
          aggregates: {
            order: { ...order, policies: { orderPayment: order.policies.archiveOnOrderPaid } },
          },
        },
        config: { storage: memory() },
      }),
    ).rejects.toThrow(
      "aggregates.order.processes.orderPayment: is also the name of aggregates.order.policies.orderPayment",
    );
  });

  it("exposes typed facades from the registry", async () => {
    const { app } = await start();
    const keys = Object.keys(app.commands).sort();
    expect(keys).toEqual(["archiveOrder", "breakOrder", "payOrder", "placeOrder", "touchOrder"]);
    expect(Object.keys(app.queries)).toEqual(["getOrder"]);
    expect(PROCESS_EVENTS.started).toBe("ProcessStarted");
    await app.stop();
  });

  it("reacts to its own appends at once when the storage notifies, without waiting for a poll", async () => {
    const { app } = await start();
    app.start();
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    await eventually(async () => expect((await app.getLag()).maxLag).toBe(0));
    await app.stop();
  });
});

describe("implementations built by create", () => {
  interface Notifier {
    send(message: string): void;
  }

  const lifecycle = (log: string[]) => {
    const create = vi.fn(({ env }: CreateArgs): Notifier & AsyncDisposable => ({
      send: (message) => log.push(`${String(Reflect.get(env, "FROM"))}: ${message}`),
      [Symbol.asyncDispose]: async () => void log.push("notifier closed"),
    }));
    const app = stamped({
      aggregates: {
        order: {
          ...orderAggregateEntry(),
          ports: { notifier: { smtp: { create } } },
        },
      },
      readModels: registry.readModels,
    } as const satisfies HandBuiltRegistry);
    return { create, app };
  };

  const loggingStorage = (log: string[], fails = false): Adapter => {
    const base = memory();
    return {
      ...base,
      createStorage: async () => {
        if (fails) throw new Error("database is down");
        const ports = await base.createStorage();
        return {
          ...ports,
          close: async () => {
            await ports.close();
            log.push("storage closed");
          },
        };
      },
    };
  };

  it("runs create once per app with its env, logger and clock, and closes it after the storage", async () => {
    const log: string[] = [];
    const { create, app: lifecycleRegistry } = lifecycle(log);
    const clock = createFixedClock();
    const { logger, entries } = createRecordingLogger();
    const app = await createApp({
      registry: lifecycleRegistry,
      config: { storage: loggingStorage(log) },
      env: { FROM: "shop" },
      logger,
      clock,
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 1 });
    await app.commands.placeOrder({ orderId: "o-2", total: 2 });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledWith({
      env: { FROM: "shop" },
      tenant: DEFAULT_TENANT,
      logger: expect.any(Object),
      clock,
    });
    create.mock.calls[0]?.[0].logger.warn("from create");
    expect(entries).toContainEqual({ level: "warn", message: "from create" });
    await app.stop();
    await app.stop();
    expect(log).toEqual([
      "shop: placed o-1 v0",
      "shop: placed o-2 v0",
      "storage closed",
      "notifier closed",
    ]);
  });

  it("gives create the tenant the app serves, DEFAULT_TENANT for one that names none", async () => {
    const { create, app: lifecycleRegistry } = lifecycle([]);
    const named = await createApp({
      registry: lifecycleRegistry,
      config: { storage: memory() },
      tenant: "acme",
    });
    const unnamed = await createApp({ registry: lifecycleRegistry, config: { storage: memory() } });
    const defaulted = await createApp({
      registry: lifecycleRegistry,
      config: { storage: memory() },
      tenant: DEFAULT_TENANT,
    });
    expect(create.mock.calls[0]?.[0]).toMatchObject({ tenant: "acme" });
    expect(create.mock.calls[1]?.[0]).toMatchObject({ tenant: DEFAULT_TENANT });
    expect(create.mock.calls[2]?.[0]).toMatchObject({ tenant: DEFAULT_TENANT });
    expect(await named.status()).toMatchObject({ tenant: { tenant: "acme" } });
    expect(await unnamed.status()).toMatchObject({ tenant: { tenant: DEFAULT_TENANT } });
    expect(await defaulted.status()).toMatchObject({ tenant: { tenant: DEFAULT_TENANT } });
    await named.stop();
    await unnamed.stop();
    await defaulted.stop();
  });

  it("refuses a tenant named with an empty string before it opens anything", async () => {
    const { create, app: lifecycleRegistry } = lifecycle([]);
    await expect(
      createApp({ registry: lifecycleRegistry, config: { storage: memory() }, tenant: "" }),
    ).rejects.toThrow(
      new ConfigurationError(
        "The tenant is named with an empty string, which names none: give it a name, or name none to serve default",
      ),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a database bound to another tenant, and a tenant whose key belongs to another database", async () => {
    const { app: lifecycleRegistry } = lifecycle([]);
    const storage = memory();
    const acme = await createApp({
      registry: lifecycleRegistry,
      config: { storage },
      tenant: "acme",
    });
    await acme.stop();
    await expect(
      createApp({ registry: lifecycleRegistry, config: { storage }, tenant: "globex" }),
    ).rejects.toThrow(
      "This database belongs to tenant acme, and the app serves globex: give globex its own database, as a bounda.config.ts that is a function of the tenant does, or name acme as the app's tenant, in BOUNDA_TENANT or --tenant",
    );
    const shared = memory();
    const keys = shared.ephemeralKeys;
    if (keys === undefined) throw new Error("memory() brings its keys");
    const runtime = { personalData: { keyWrapper: keys.keyWrapper, tenantKeys: keys.tenantKeys } };
    const first = await createApp({
      registry: lifecycleRegistry,
      config: { storage: shared, runtime },
    });
    await first.stop();
    await expect(
      createApp({
        registry: lifecycleRegistry,
        config: { storage: createNodeSqliteAdapter().adapter, runtime },
      }),
    ).rejects.toThrow("The tenant key store holds the key of tenant default for another database");
  });

  it("closes what create built when the app fails to start", async () => {
    const log: string[] = [];
    const { app: lifecycleRegistry } = lifecycle(log);
    await expect(
      createApp({ registry: lifecycleRegistry, config: { storage: loggingStorage(log, true) } }),
    ).rejects.toThrow("database is down");
    expect(log).toEqual(["notifier closed"]);
  });

  it("closes the storage and the read models already open when a read model fails to open", async () => {
    const log: string[] = [];
    const { app: lifecycleRegistry } = lifecycle(log);
    const counting = countingAdapter();
    const adapter: Adapter = {
      ...counting.adapter,
      createReadModel: async <Row extends object>(args: CreateReadModelArgs) => {
        if (args.name === "broken") throw new Error("read model database is down");
        return counting.adapter.createReadModel<Row>(args);
      },
    };
    const twoReadModels = {
      ...lifecycleRegistry,
      readModels: { ...lifecycleRegistry.readModels, broken: registry.readModels.orderSummary },
    } as const satisfies HandBuiltRegistry;
    await expect(
      createApp({ registry: twoReadModels, config: { storage: adapter } }),
    ).rejects.toThrow("read model database is down");
    expect(counting.closes()).toEqual({ storage: 1, readModels: 1 });
    expect(log).toEqual(["notifier closed"]);
  });

  it("reports a part of the status whose store cannot be read unreadable, and still the others", async () => {
    const base = memory();
    let down = false;
    const refuse = (what: string) => async (): Promise<never> => {
      throw new Error(`${what} unreadable`);
    };
    const adapter: Adapter = {
      ...base,
      createStorage: async () => {
        const ports = await base.createStorage();
        return {
          ...ports,
          subscriberFailures: {
            ...ports.subscriberFailures,
            list: (...args) =>
              down ? refuse("failures")() : ports.subscriberFailures.list(...args),
          },
        };
      },
      createReadModel: async <Row extends object>(args: CreateReadModelArgs) => {
        const ports = await base.createReadModel<Row>(args);
        return {
          ...ports,
          checkpointStore: {
            ...ports.checkpointStore,
            get: (name) => (down ? refuse("read model")() : ports.checkpointStore.get(name)),
          },
        };
      },
    };
    const { logger, entries } = createRecordingLogger();
    const app = await createApp({
      registry,
      config: { storage: adapter, ports: { order: { notifier: "memory" } } },
      logger,
    });
    const read = await app.status();
    const { personalDataBackfill: _backfill, frozen, ...lag } = await app.getLag();
    expect(frozen).toBe(false);
    expect(read.lag).toEqual(lag);
    down = true;
    const status = await app.status();
    expect(unreadableParts(read)).toEqual([]);
    expect(unreadableParts(status)).toEqual([
      "lag (projection:orderSummary)",
      "subscriberFailures",
      // Its purge reads the same store.
      "subscriberFailureRetention",
    ]);
    expect(status).toEqual({
      ...read,
      lag: {
        ...read.lag,
        maxLag: null,
        subscribers: readPart(read.lag).subscribers.map((each) =>
          each.subscriber === "projection:orderSummary"
            ? { subscriber: each.subscriber, unreadable: true }
            : each,
        ),
      },
      subscriberFailures: { unreadable: true },
      subscriberFailureRetention: {
        retentionMs: readPart(read.subscriberFailureRetention)?.retentionMs,
        unreadable: true,
      },
    });
    expect(
      entries
        .filter(({ level }) => level === "error")
        .map(({ message, fields }) => [message, fields?.part ?? fields?.subscriber])
        .sort(),
    ).toEqual([
      ["a part of the status could not be read", "subscriberFailures"],
      ["a subscriber's checkpoint could not be read", "projection:orderSummary"],
      ["subscriber failures past the retention could not be read", undefined],
    ]);
    // The lag as `getLag()` reports it is the status' lag, with the backfill the status reads apart.
    expect(await app.getLag()).toEqual({
      ...status.lag,
      personalDataBackfill: null,
      frozen: false,
    });
    await app.stop();
  });

  it("closes the read models and the storage when a step after opening them fails", async () => {
    const counting = countingAdapter();
    const adapter: Adapter = {
      ...counting.adapter,
      createStorage: async () => {
        const ports = await counting.adapter.createStorage();
        return {
          ...ports,
          checkpointStore: {
            ...ports.checkpointStore,
            list: async () => {
              throw new Error("checkpoints unreadable");
            },
          },
        };
      },
    };
    await expect(
      createApp({
        registry,
        config: { storage: adapter, ports: { order: { notifier: "memory" } } },
      }),
    ).rejects.toThrow("checkpoints unreadable");
    expect(counting.closes()).toEqual({ storage: 1, readModels: 1 });
  });

  it("refuses a configuration that names a read model or an aggregate the registry lacks", async () => {
    const counting = countingAdapter();
    const createStorage = vi.spyOn(counting.adapter, "createStorage");
    await expect(
      createApp({
        registry,
        config: {
          storage: counting.adapter,
          readModels: { orderSumary: memory() },
          runtime: { overrides: { ordr: { commands: { timeout: "1s" } } } },
          ports: { order: { notifier: "memory" } },
        },
      }),
    ).rejects.toThrow(
      new ConfigurationError(
        [
          "Invalid configuration:",
          '  readModels.orderSumary: there is no read model "orderSumary"; the registry has: orderSummary',
          '  runtime.overrides.ordr: there is no aggregate "ordr"; the registry has: order',
        ].join("\n"),
      ),
    );
    expect(createStorage).not.toHaveBeenCalled();
  });

  it("still closes the storage when closing a read model fails on stop", async () => {
    const counting = countingAdapter();
    const adapter: Adapter = {
      ...counting.adapter,
      createReadModel: async <Row extends object>(args: CreateReadModelArgs) => {
        const ports = await counting.adapter.createReadModel<Row>(args);
        return {
          ...ports,
          close: async () => {
            throw new Error("read model database is gone");
          },
        };
      },
    };
    const app = await createApp({
      registry,
      config: { storage: adapter, ports: { order: { notifier: "memory" } } },
    });
    await expect(app.stop()).rejects.toThrow("read model database is gone");
    expect(counting.closes().storage).toBe(1);
  });

  it("builds a fresh port for every app on the same registry", async () => {
    const log: string[] = [];
    const { create, app: lifecycleRegistry } = lifecycle(log);
    const first = await createApp({ registry: lifecycleRegistry, config: { storage: memory() } });
    const second = await createApp({ registry: lifecycleRegistry, config: { storage: memory() } });
    expect(create).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ env: {} }));
    await first.stop();
    expect(log).toEqual(["notifier closed"]);
    await second.stop();
  });

  it("opens no storage when a create fails", async () => {
    const counting = countingAdapter();
    const createStorage = vi.spyOn(counting.adapter, "createStorage");
    const failing = stamped({
      aggregates: {
        order: {
          ...orderAggregateEntry(),
          ports: {
            notifier: {
              smtp: {
                create: () => {
                  throw new Error("SMTP_URL is not set");
                },
              },
            },
          },
        },
      },
      readModels: {},
    } as const satisfies HandBuiltRegistry);
    await expect(
      createApp({ registry: failing, config: { storage: counting.adapter } }),
    ).rejects.toThrow("SMTP_URL is not set");
    expect(createStorage).not.toHaveBeenCalled();
  });

  it("builds no implementation to rebuild a read model", async () => {
    const log: string[] = [];
    const { create, app: lifecycleRegistry } = lifecycle(log);
    const storage = memory();
    const app = await createApp({ registry: lifecycleRegistry, config: { storage } });
    await app.commands.placeOrder({ orderId: "o-1", total: 1 });
    expect(create).toHaveBeenCalledTimes(1);
    await app.rebuildReadModel("orderSummary");
    expect(create).toHaveBeenCalledTimes(1);
    await app.stop();
  });
});

const quiet = stamped({
  aggregates: { order: orderAggregateEntry() },
  readModels: registry.readModels,
} as const satisfies HandBuiltRegistry);

const open = <R extends Registry>(app: R, storage: Adapter) =>
  createApp({
    registry: app,
    config: { storage, ports: { order: { notifier: "memory" } } },
    ids: createSequentialIdGenerator(),
    clock: createFixedClock(),
  });

const archived = async (storage: Adapter): Promise<readonly string[]> => {
  const { eventStore } = await storage.createStorage();
  const events = await eventStore.readAll({ afterPosition: 0, limit: 100 });
  return events.filter((event) => event.type === "OrderArchived").map((event) => event.aggregateId);
};

describe("policies and processes follow the stream from when they are deployed", () => {
  it("gives an app without policies or processes nothing to wake up for", async () => {
    const storage = memory();
    const app = await open(quiet, storage);
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    await app.catchUpReadModels();

    const lag = await app.getLag();
    expect(lag.subscribers.map((subscriber) => subscriber.subscriber)).toEqual([
      "projection:orderSummary",
    ]);
    expect(lag.maxLag).toBe(0);
    const { checkpointStore } = await storage.createStorage();
    // The table opened, the generation the restore watch moved after the pass that projected the order, and where
    // the stream stood when the read model's table started to fill, nothing being sealed for good.
    expect((await checkpointStore.list()).map((checkpoint) => checkpoint.subscriber)).toEqual([
      openedMark("orderSummary"),
      "runtime:generation",
      redactedFromMark("orderSummary"),
      "projection:orderSummary",
    ]);
    await app.stop();
  });

  it("leaves alone the checkpoints of the policies and processes an app no longer has", async () => {
    const storage = memory();
    const { checkpointStore } = await storage.createStorage();
    await checkpointStore.set("policies", 3);
    await checkpointStore.set("processes", 3);
    await checkpointStore.set("projection:orderSummary", 3);

    const app = await open(quiet, storage);
    expect(await checkpointStore.list()).toEqual([
      { subscriber: "policies", position: 3 },
      { subscriber: "processes", position: 3 },
      { subscriber: "projection:orderSummary", position: 3 },
      { subscriber: openedMark("orderSummary"), position: 1 },
    ]);
    await app.stop();
  });

  it("keeps an instance still running policies where it was when a deploy drops them", async () => {
    const storage = memory();
    const before = await open(quiet, storage);
    await before.commands.placeOrder({ orderId: "o-1", total: 42 });
    await before.commands.payOrder({ orderId: "o-1", method: "card" });
    await before.stop();

    const old = await open(registry, storage);
    const dropped = await open(quiet, storage);
    await old.commands.placeOrder({ orderId: "o-2", total: 7 });
    await old.commands.payOrder({ orderId: "o-2", method: "card" });
    await old.runUntilIdle();
    expect(await archived(storage)).toEqual(["o-2"]);
    await old.stop();
    await dropped.stop();
  });

  it("starts a first policy and process at the head, not at the history before them", async () => {
    const storage = memory();
    const before = await open(quiet, storage);
    await before.commands.placeOrder({ orderId: "o-1", total: 42 });
    await before.commands.payOrder({ orderId: "o-1", method: "card" });
    await before.stop();

    const after = await open(registry, storage);
    const { checkpointStore } = await storage.createStorage();
    expect(await checkpointStore.get("policies")).toBe(2);
    expect(await checkpointStore.get("processes")).toBe(2);
    await after.commands.placeOrder({ orderId: "o-2", total: 7 });
    await after.commands.payOrder({ orderId: "o-2", method: "card" });
    await after.runUntilIdle();

    expect(await archived(storage)).toEqual(["o-2"]);
    expect(await after.queries.getOrder({ orderId: "o-1" })).toMatchObject({ status: "paid" });
    await after.stop();
  });

  it("keeps no freeze for an app without a tenant key record, and logs nothing of it", async () => {
    const recording = createRecordingLogger();
    // Nothing personal and no keys: no record of the tenant's key to read.
    const plain = stamped({
      aggregates: {
        counter: {
          state: { initialState: {} },
          events: {
            counted: {
              payload: ({ z, notPersonal }: EventPayloadArgs) =>
                z.object({ by: notPersonal(z.number()) }),
              evolve: () => ({}),
            },
          },
          commands: {
            count: {
              module: {
                payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                  z.object({ counterId: notPersonal(z.string()) }),
                handler: ({
                  events,
                }: {
                  events: Record<string, (payload?: unknown) => unknown>;
                }) => [events.counted?.({ by: 1 })],
              },
            },
          },
          policies: {},
          processes: {},
        },
      },
      readModels: {},
    } as unknown as Registry);
    const app = await createApp({
      registry: plain,
      // On a file: no keys a database in memory would bring for the test.
      config: {
        storage: createNodeSqliteAdapter(
          join(mkdtempSync(join(tmpdir(), "bounda-plain-")), "app.db"),
        ).adapter,
      },
      clock: createFixedClock(),
      logger: recording.logger,
    });
    await (
      app.commands as unknown as Record<string, (payload: unknown) => Promise<unknown>>
    ).count?.({ counterId: "c-1" });
    await app.runUntilIdle();
    expect(recording.entries.filter(({ level }) => level === "error")).toEqual([]);
    await app.stop();
  });

  it("starts a first policy and process on a frozen tenant at the head it started on, so what the thaw let in is delivered", async () => {
    const storage = memory();
    const before = await open(quiet, storage);
    await before.commands.placeOrder({ orderId: "o-1", total: 42 });
    await before.commands.payOrder({ orderId: "o-1", method: "card" });
    await before.freezeTenant("default");
    await before.stop();

    const after = await open(registry, storage);
    const { checkpointStore } = await storage.createStorage();
    expect(await checkpointStore.get("policies")).toBe(0);
    await after.unfreezeTenant("default");
    await after.commands.placeOrder({ orderId: "o-2", total: 7 });
    await after.commands.payOrder({ orderId: "o-2", method: "card" });
    await after.runUntilIdle();

    expect(await archived(storage)).toEqual(["o-2"]);
    await after.stop();
  });

  it("keeps a checkpoint a policy already has, however far behind", async () => {
    const storage = memory();
    const first = await open(registry, storage);
    await first.commands.placeOrder({ orderId: "o-1", total: 42 });
    await first.commands.payOrder({ orderId: "o-1", method: "card" });
    await first.stop();

    const second = await open(registry, storage);
    await second.runUntilIdle();
    expect(await archived(storage)).toEqual(["o-1"]);
    await second.stop();
  });

  it("leaves a checkpoint halfway through the log where it is", async () => {
    const storage = memory();
    const first = await open(registry, storage);
    await first.commands.placeOrder({ orderId: "o-1", total: 42 });
    await first.commands.payOrder({ orderId: "o-1", method: "card" });
    await first.runUntilIdle();
    await first.commands.placeOrder({ orderId: "o-2", total: 7 });
    await first.commands.payOrder({ orderId: "o-2", method: "card" });
    await first.stop();
    const { checkpointStore, eventStore } = await storage.createStorage();
    const halfway = await checkpointStore.get("policies");
    expect(halfway).toBeGreaterThan(0);
    expect(halfway).toBeLessThan(await eventStore.lastPosition());

    const second = await open(registry, storage);
    expect(await checkpointStore.get("policies")).toBe(halfway);
    await second.runUntilIdle();
    expect(await archived(storage)).toEqual(["o-1", "o-2"]);
    await second.stop();
  });
});
