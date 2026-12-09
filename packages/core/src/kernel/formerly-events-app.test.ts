import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../adapter/storage/table.ts";
import type { RuntimeConfig } from "../config/types.ts";
import { createFixedClock } from "../contracts/clock.ts";
import type { StoredDispatch } from "../contracts/command.ts";
import { ConfigurationError, SchemaAheadError, ValidationError } from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { createSequentialIdGenerator } from "../contracts/ids.ts";
import { silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../modules/payload.ts";
import type { Registry } from "../modules/registry.ts";
import type { UpcastContext } from "../modules/upcast.ts";
import { type FieldsArgs, fieldBuilder } from "../modules/view.ts";
import { createTestApp, createTestKeys } from "../testing/index.ts";
import { stamped } from "../testing/stamped.ts";
import { type BoundaApp, createApp } from "./app.ts";
import { rebuildReadModel } from "./read-model/rebuild.ts";

const START = new Date("2026-06-01T00:00:00.000Z");
const HOUR = 3_600_000;

interface OrderState {
  readonly status: string;
  readonly total: number;
}

interface OrderRow {
  readonly orderId: string;
  readonly status: string;
  readonly total: number;
}

interface HandlerArgs {
  readonly event: StoredEvent;
  readonly state: OrderState;
  readonly command: { readonly payload: Record<string, unknown> };
  readonly events: Record<string, (payload?: unknown) => unknown>;
}

interface ProjectArgs {
  readonly event: StoredEvent;
  readonly table: Table<OrderRow>;
}

// What reacted to what, `notify:OrderPlaced:o-1`; what refuses while it is in `failing`.
const ran: string[] = [];
const failing = new Set<string>();

const reaction = (name: string, delay?: string) => ({
  module: {
    ...(delay === undefined ? {} : { delay }),
    handler: ({ event }: HandlerArgs) => {
      if (failing.has(name)) throw new ValidationError(`${name} refuses`, []);
      ran.push(`${name}:${event.type}:${event.aggregateId}`);
    },
  },
});

const orderPaid = { evolve: ({ state }: HandlerArgs) => ({ ...state, status: "paid" }) };

const orderCommand = (fields: (args: CommandPayloadArgs) => object, handler: unknown) => ({
  module: {
    payload: (args: CommandPayloadArgs) =>
      args.z.object({ orderId: args.notPersonal(args.z.string()), ...fields(args) }),
    handler,
  },
});

const createFields = ({ z, person, personal, notPersonal }: CommandPayloadArgs) => ({
  customerId: person(z.string()),
  note: personal(z.string()),
  total: notPersonal(z.number()),
});

const payOrder = orderCommand(
  () => ({}),
  ({ state, events }: HandlerArgs) => {
    if (state.status === "new") throw new ValidationError("no such order", []);
    return [events.orderPaid?.()];
  },
);

const view = {
  fields: ({ f }: FieldsArgs) => ({
    orderId: f.string().primaryKey().notPersonal(),
    status: f.string().notPersonal(),
    total: f.number().notPersonal(),
  }),
  holdsPersonalData: false as const,
};

const placed =
  (total: (payload: Record<string, number>) => number) =>
  async ({ event, table }: ProjectArgs) => {
    if (failing.has("orders")) throw new Error("orders refuses");
    const payload = event.payload as Record<string, number>;
    await table.upsert({ orderId: event.aggregateId, status: event.type, total: total(payload) });
  };

const paid = async ({ event, table }: ProjectArgs) => {
  await table.update({ orderId: event.aggregateId }, { status: "OrderPaid" });
};

// Every process step, as the handler named after the event that started it saw it.
const fulfilment = (startedBy: (events: Record<string, Record<string, string>>) => string) => ({
  module: {
    config: ({ events }: { events: Record<string, Record<string, string>> }) => ({
      startedBy: [startedBy(events)],
      timeout: "30d",
    }),
  },
  handlers: {
    order: {
      orderCreated: {
        handler: ({ event, state }: HandlerArgs) => {
          ran.push(`fulfil:${event.type}:${event.aggregateId}`);
          return state;
        },
      },
    },
  },
});

// The app before the rename: an order is created, names its customer, and is paid. What reacts
// to the creation is named after it.
const before = stamped({
  aggregates: {
    order: {
      state: { initialState: { status: "new", total: 0 } },
      stateFingerprint: "before",
      events: {
        orderCreated: {
          payload: ({ z, person, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              customerId: person(z.string()),
              note: personal(z.string()),
              total: notPersonal(z.number()),
            }),
          begin: ({ event }: HandlerArgs) => ({
            status: "created",
            total: (event.payload as { total: number }).total,
          }),
        },
        orderPaid,
      },
      commands: {
        createOrder: orderCommand(createFields, ({ command, events }: HandlerArgs) => [
          events.orderCreated?.({
            customerId: command.payload.customerId,
            note: command.payload.note,
            total: command.payload.total,
          }),
        ]),
        payOrder,
      },
      policies: {
        notifyOnOrderCreated: reaction("notify"),
        chargeOnOrderCreated: reaction("charge"),
        remindOnOrderCreated: reaction("remind", "1h"),
      },
      processes: { fulfilment: fulfilment((events) => events.order?.OrderCreated ?? "") },
    },
  },
  readModels: {
    orders: {
      view,
      projections: {
        order: {
          orderCreated: { project: placed(({ total }) => total ?? 0) },
          orderPaid: { project: paid },
        },
      },
      queries: {},
    },
    audit: {
      view,
      projections: {
        order: {
          orderCreated: {
            project: async ({ event }: ProjectArgs) => {
              if (failing.has("audit")) throw new Error(`audit refuses ${event.aggregateId}`);
            },
          },
        },
      },
      queries: {},
    },
  },
} as unknown as Registry);

// What the chain saw of each event it upcast.
const upcast: UpcastContext[] = [];

// The app once `OrderCreated` is `OrderPlaced`, whose `total` became `amount` in its second
// version. Nothing named after the creation is renamed: it keeps reacting, to the current event.
const after = stamped({
  ...before,
  aggregates: {
    order: {
      ...before.aggregates.order,
      stateFingerprint: "after",
      events: {
        orderPlaced: {
          payload: ({ z, person, personal, notPersonal }: EventPayloadArgs) =>
            z.object({
              customerId: person(z.string()),
              note: personal(z.string()),
              amount: notPersonal(z.number()),
            }),
          begin: ({ event }: HandlerArgs) => ({
            status: "created",
            total: (event.payload as { amount: number }).amount,
          }),
        },
        orderPaid,
      },
      upcasts: {
        orderPlaced: {
          formerly: ["OrderCreated"],
          upcasts: [
            (
              { total, ...payload }: { customerId: string; note: string; total: number },
              context: UpcastContext,
            ) => {
              upcast.push(context);
              return { ...payload, amount: total };
            },
          ],
        },
      },
      commands: {
        createOrder: orderCommand(createFields, ({ command, events }: HandlerArgs) => [
          events.orderPlaced?.({
            customerId: command.payload.customerId,
            note: command.payload.note,
            amount: command.payload.total,
          }),
        ]),
        payOrder,
      },
      processes: { fulfilment: fulfilment((events) => events.order?.OrderPlaced ?? "") },
    },
  },
  readModels: {
    ...before.readModels,
    orders: {
      view,
      projections: {
        order: {
          orderCreated: { project: placed(({ amount }) => amount ?? 0) },
          orderPaid: { project: paid },
        },
      },
      queries: {},
    },
  },
} as unknown as Registry);

// What a settlement read model does: it refuses while `failing` holds "settlements".
const settled = async ({ event }: ProjectArgs) => {
  if (failing.has("settlements")) throw new Error(`settlements refuses ${event.aggregateId}`);
};

// The app before `OrderSettled` is merged into `OrderPaid`: an order is paid or settled, each its
// own event with its own policy, and settlements have a read model of their own.
const beforeMerge = stamped({
  ...before,
  aggregates: {
    order: {
      ...before.aggregates.order,
      events: { ...before.aggregates.order?.events, orderSettled: orderPaid },
      commands: {
        ...before.aggregates.order?.commands,
        settleOrder: orderCommand(
          () => ({}),
          ({ events }: HandlerArgs) => [events.orderSettled?.()],
        ),
      },
      policies: {
        ...before.aggregates.order?.policies,
        receiptOnOrderPaid: reaction("receipt"),
        ledgerOnOrderSettled: reaction("ledger"),
      },
    },
  },
  readModels: {
    ...before.readModels,
    settlements: {
      view,
      projections: { order: { orderSettled: { project: settled } } },
      queries: {},
    },
  },
} as unknown as Registry);

// `OrderSettled` merged into `OrderPaid`, which an upcast tells apart by the name each was stored
// under. What was named after the settlement keeps its name, and names in `on` what it takes now.
const afterMerge = (
  ledger: object = { ...reaction("ledger").module, on: "OrderPaid" },
  settlement: object = { on: "OrderPaid", project: settled },
) =>
  stamped({
    ...beforeMerge,
    aggregates: {
      order: {
        ...before.aggregates.order,
        stateFingerprint: "merged",
        upcasts: {
          orderPaid: {
            merged: ["OrderSettled"],
            upcasts: [
              (payload: object, context: UpcastContext) => {
                upcast.push(context);
                return payload;
              },
            ],
          },
        },
        policies: {
          ...before.aggregates.order?.policies,
          receiptOnOrderPaid: reaction("receipt"),
          ledgerOnOrderSettled: { module: ledger },
        },
      },
    },
    readModels: {
      ...before.readModels,
      settlements: { view, projections: { order: { orderSettled: settlement } }, queries: {} },
    },
  } as unknown as Registry);

// The same app with nothing marked personal, for what the marks of personal data would tell apart
// across the rename.
const unmarked = (registry: Registry): Registry => {
  const order = registry.aggregates.order as Registry["aggregates"][string];
  const unmarking =
    <Args extends { readonly notPersonal: unknown }>(payload: (args: never) => unknown) =>
    (args: Args) =>
      payload({ ...args, person: args.notPersonal, personal: args.notPersonal } as never);
  return {
    ...registry,
    aggregates: {
      order: {
        ...order,
        events: Object.fromEntries(
          Object.entries(order.events).map(([key, event]) => [
            key,
            event.payload === undefined
              ? event
              : { ...event, payload: unmarking<EventPayloadArgs>(event.payload) },
          ]),
        ),
        commands: Object.fromEntries(
          Object.entries(order.commands).map(([key, { module }]) => [
            key,
            {
              module: {
                ...module,
                ...(module.payload === undefined
                  ? {}
                  : { payload: unmarking<CommandPayloadArgs>(module.payload) }),
              },
            },
          ]),
        ),
      },
    },
  } as Registry;
};

// The data an app runs on, opened by each start as a restart opens it.
interface Store {
  readonly open: () => Adapter;
  readonly personalData: NonNullable<RuntimeConfig["personalData"]>;
  // A copy of the data as it is now, as a backup holds it; `null` where none can be taken.
  readonly copy: (() => Store) | null;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  ran.length = 0;
  upcast.length = 0;
  failing.clear();
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  return { open: () => adapter, personalData: {}, copy: null };
};

// Every start opens the file anew; keys and the forget ledger outlive them, as a deployment's do.
const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-formerly-"));
  directories.push(directory);
  const personalData = { ...createTestKeys(), forgetLedger: { store: memory() } };
  const at = (file: string): Store => ({
    open: () => {
      const sqlite = createNodeSqliteAdapter(file);
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    personalData,
    copy: () => {
      const copied = join(directory, `copy-${directories.length}-${Math.random()}.db`);
      copyFileSync(file, copied);
      return at(copied);
    },
  });
  return at(join(directory, "store.db"));
};

const runtime = (store: Store): RuntimeConfig => ({
  policies: { retry: { strategy: "none" } },
  processes: { retry: { strategy: "none" } },
  overrides: { order: { snapshot: { every: 1 } } },
  personalData: store.personalData,
});

let starts = 0;

// An instance of the app, with ids of its own, as each instance over one store has.
const start = async (store: Store, registry: Registry, now = START) => {
  starts += 1;
  const adapter = store.open();
  const clock = createFixedClock(now);
  const app = await createApp<Registry>({
    registry,
    config: { storage: adapter, runtime: runtime(store) },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock,
    logger: silentLogger,
  });
  stops.push(() => app.stop());
  return { app, clock, adapter };
};

const command = (
  app: BoundaApp<Registry>,
  type: string,
  payload: object,
  options?: object,
): Promise<StoredDispatch> =>
  (app.commands as Record<string, (payload: object, options?: object) => Promise<StoredDispatch>>)[
    type
  ]?.(payload, options) as Promise<StoredDispatch>;

const create = (app: BoundaApp<Registry>, orderId: string, total: number, options?: object) =>
  command(
    app,
    "createOrder",
    { orderId, customerId: `c-${orderId}`, note: "ring twice", total },
    options,
  );

const rowsOf = async (adapter: Adapter): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({
      name: "orders",
      fields: view.fields({ f: fieldBuilder }),
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

// The order events as stored: their type, schema version and stream.
const storedOf = async (adapter: Adapter) =>
  (await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 }))
    .filter(({ aggregateType }) => aggregateType === "order")
    .map(({ type, aggregateId, metadata }) => `${type}@${metadata.schemaVersion}:${aggregateId}`);

// What the app before wrote and left: `o-1` created, reacted to and its charge given up, its
// reminder due an hour later; `o-3` created with nothing run after it.
const written = async (store: Store, registry = before) => {
  const { app } = await start(store, registry);
  failing.add("charge");
  const first = await create(app, "o-1", 10, { idempotencyKey: "create-o-1" });
  await app.runUntilIdle();
  failing.delete("charge");
  const third = await create(app, "o-3", 30);
  await app.stop();
  return { first, third, reactedBefore: [...ran.splice(0)] };
};

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an app whose event type was renamed, on %s", (_name, storeOf) => {
  it("folds, projects and rebuilds seeded history stored under the former name, the chain told the stored name, and writes the current one", async () => {
    const store = storeOf();
    const adapter = store.open();
    const { app } = await createTestApp({
      registry: after,
      adapter,
      config: { runtime: runtime(store) },
      now: START,
      events: [
        {
          aggregateType: "order",
          aggregateId: "o-1",
          type: "OrderCreated",
          payload: { customerId: "c-o-1", note: "ring twice", total: 10 },
          marks: { person: "customerId", fields: ["note"] },
        },
      ],
    });
    stops.push(() => app.stop());
    await app.runUntilIdle();
    await command(app, "payOrder", { orderId: "o-1" });
    await create(app, "o-2", 7);
    await app.runUntilIdle();
    expect(upcast.map(({ type, aggregateId }) => `${type}:${aggregateId}`)).toContain(
      "OrderCreated:o-1",
    );
    const rows = [
      { orderId: "o-1", status: "OrderPaid", total: 10 },
      { orderId: "o-2", status: "OrderPlaced", total: 7 },
    ];
    expect(await rowsOf(adapter)).toEqual(rows);
    // The backfill walk upcast the seeded event in place, under the name it was stored with.
    expect(await storedOf(adapter)).toEqual([
      "OrderCreated@2:o-1",
      "OrderPaid@1:o-1",
      "OrderPlaced@2:o-2",
    ]);
    await app.rebuildReadModel("orders");
    expect(await rowsOf(adapter)).toEqual(rows);
    await app.stop();

    // Without the app, a rebuild checks the catalogue as a start does: the code before the rename
    // fails it.
    const config = { storage: store.open(), runtime: runtime(store) };
    const unowned = 'order.OrderPlaced: no module of the aggregate "order" names it';
    await rebuildReadModel({ registry: after, config, name: "orders" });
    expect(await rowsOf(config.storage)).toEqual(rows);
    await expect(rebuildReadModel({ registry: before, config, name: "orders" })).rejects.toThrow(
      unowned,
    );
  });

  it("keeps each reaction named after the former name where it was, and retries a letter given up before under the current name", async () => {
    const store = storeOf();
    const { reactedBefore } = await written(store);
    expect(reactedBefore).toEqual(["notify:OrderCreated:o-1", "fulfil:OrderCreated:o-1"]);
    const { app, clock } = await start(store, after);
    await app.runUntilIdle();
    // Their checkpoints held: `o-1` is not reacted to again, `o-3` is, as the current event.
    expect(ran.splice(0).sort()).toEqual([
      "charge:OrderPlaced:o-3",
      "fulfil:OrderPlaced:o-3",
      "notify:OrderPlaced:o-3",
    ]);
    const [letter] = await app.deadLetters.list();
    expect(letter).toMatchObject({
      kind: "policy",
      handler: "order.chargeOnOrderCreated",
      eventType: "OrderPlaced",
      aggregateId: "o-1",
    });
    expect(await app.deadLetters.get(letter?.id ?? "")).toMatchObject({ eventType: "OrderPlaced" });
    await app.deadLetters.retry(letter?.id ?? "");
    expect(ran.splice(0)).toEqual(["charge:OrderPlaced:o-1"]);

    // The reminders scheduled before the rename run on the current event; one that gives up
    // names it too.
    failing.add("remind");
    clock.advance(HOUR);
    await app.runUntilIdle();
    expect(
      (await app.deadLetters.list({ status: "failed" })).map(
        ({ handler, eventType, aggregateId }) => [handler, eventType, aggregateId],
      ),
    ).toEqual([
      ["order.remindOnOrderCreated", "OrderPlaced", "o-1"],
      ["order.remindOnOrderCreated", "OrderPlaced", "o-3"],
    ]);
  });

  it("files a reminder scheduled before the rename, whose policy is gone since, under the current name", async () => {
    const store = storeOf();
    await written(store);
    const order = after.aggregates.order as Registry["aggregates"][string];
    const { remindOnOrderCreated: _gone, ...policies } = order.policies;
    const { app, clock, adapter } = await start(store, {
      ...after,
      aggregates: { order: { ...order, policies } },
    });
    clock.advance(HOUR);
    await app.runUntilIdle();
    const reminders = (letters: readonly { handler: string; eventType: string }[]) =>
      letters
        .filter(({ handler }) => handler === "order.remindOnOrderCreated")
        .map(({ eventType }) => eventType);
    expect(reminders(await app.deadLetters.list())).toEqual(["OrderPlaced"]);
    // Its row too, as a policy's own letter is filed, for what hands rows out as stored.
    expect(reminders(await (await adapter.createStorage()).deadLetterStore.list())).toEqual([
      "OrderPlaced",
    ]);
  });

  it.each([
    ["marked", (registry: Registry) => registry],
    ["unmarked", unmarked],
  ])(
    "replays an answer remembered before the rename, %s, and catches read models up through one, under the current name",
    async (_marking, marking) => {
      const store = storeOf();
      const { first, third } = await written(store, marking(before));
      expect(first.eventTypes).toEqual(["OrderCreated"]);
      const { app, adapter } = await start(store, marking(after));
      const replayed = await create(app, "o-1", 10, { idempotencyKey: "create-o-1" });
      expect(replayed).toEqual({ ...first, eventTypes: ["OrderPlaced"] });
      // `o-3` was never projected: catching up through what its command answered projects it.
      await app.catchUpReadModels({ through: third });
      expect(await rowsOf(adapter)).toContainEqual({
        orderId: "o-3",
        status: "OrderPlaced",
        total: 30,
      });
    },
  );

  it("lists a subscriber failure from before the rename, and the status, under the current name", async () => {
    const store = storeOf();
    const { app: older } = await start(store, before);
    failing.add("audit");
    await create(older, "o-1", 10);
    await older.runUntilIdle({ maxPasses: 3 });
    await older.stop();
    failing.delete("audit");
    const { app } = await start(store, after);
    const [failure] = await app.subscriberFailures.list();
    expect(failure).toMatchObject({ subscriber: "projection:audit", eventType: "OrderPlaced" });
    expect(await app.subscriberFailures.get("projection:audit")).toMatchObject({
      eventType: "OrderPlaced",
    });
    expect((await app.status()).subscriberFailures).toEqual([
      expect.objectContaining({ subscriber: "projection:audit", eventType: "OrderPlaced" }),
    ]);
  });

  it("exports a person's and the tenant's events, failures and answers under the current name", async () => {
    const store = storeOf();
    const { app: older } = await start(store, before);
    failing.add("audit");
    await create(older, "o-1", 10, { idempotencyKey: "create-o-1" });
    await older.runUntilIdle({ maxPasses: 3 });
    await older.stop();
    failing.delete("audit");
    const { app } = await start(store, after);
    const exported = await app.exportPersonalData("c-o-1");
    expect(exported.events.map(({ type, aggregateId }) => `${type}:${aggregateId}`)).toEqual([
      "OrderPlaced:o-1",
    ]);
    expect(exported.subscriberFailures).toEqual([
      expect.objectContaining({ subscriber: "projection:audit", eventType: "OrderPlaced" }),
    ]);
    expect(exported.answers.map(({ outcome }) => (outcome as StoredDispatch).eventTypes)).toEqual([
      ["OrderPlaced"],
    ]);
    await app.freezeTenant("default");
    const types: string[] = [];
    for await (const part of await app.exportTenant("default")) {
      if (part.kind === "event" && part.event.aggregateType === "order") {
        types.push(part.event.type);
      }
    }
    expect(types).toEqual(["OrderPlaced"]);
  });

  it("refolds a snapshot taken before the rename once, under the new fingerprint", async () => {
    const store = storeOf();
    const { app: older, adapter: olderAdapter } = await start(store, before);
    await create(older, "o-1", 10);
    await older.runUntilIdle();
    const snapshotOf = async (adapter: Adapter) =>
      (await adapter.createStorage()).snapshotStore.get({
        aggregateType: "order",
        aggregateId: "o-1",
      });
    expect((await snapshotOf(olderAdapter))?.fingerprint).toMatch(/^before:/);
    await older.stop();
    const { app, adapter } = await start(store, after);
    await command(app, "payOrder", { orderId: "o-1" });
    await app.runUntilIdle();
    expect(await snapshotOf(adapter)).toMatchObject({
      version: 2,
      fingerprint: expect.stringMatching(/^after:/),
    });
    // The snapshot stands for the stream: a command on it folds from it.
    await expect(command(app, "payOrder", { orderId: "o-1" })).resolves.toMatchObject({
      version: 3,
    });
  });

  it("runs beside the code before it during a deploy: that code refuses what this one writes and cannot start again, and this one reads what that one keeps writing", async () => {
    const store = storeOf();
    const { app: older } = await start(store, before);
    const { app: newer } = await start(store, after);
    await create(newer, "o-5", 5);
    await expect(command(older, "payOrder", { orderId: "o-5" })).rejects.toBeInstanceOf(
      SchemaAheadError,
    );
    await create(older, "o-6", 6);
    await expect(command(newer, "payOrder", { orderId: "o-6" })).resolves.toMatchObject({
      eventTypes: ["OrderPaid"],
    });
    await older.stop();
    await expect(start(store, before)).rejects.toThrow(ConfigurationError);
    await expect(start(store, before)).rejects.toThrow(
      'order.OrderPlaced: no module of the aggregate "order" names it',
    );
  });

  it("refuses code from before the rename once this one started, before it wrote anything, as a rebuild without the app does", async () => {
    const store = storeOf();
    await written(store);
    await stopped(start(store, after));
    const refused = new ConfigurationError(
      'The store holds events this code does not account for:\n- order.OrderCreated: it takes "OrderCreated", which the store holds as a name of the event "OrderPlaced", which this code does not declare: if OrderCreated is that event renamed back, list "OrderPlaced" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    );
    await expect(start(store, before)).rejects.toThrow(refused);
    const config = { storage: store.open(), runtime: runtime(store) };
    await expect(rebuildReadModel({ registry: before, config, name: "orders" })).rejects.toThrow(
      refused,
    );
  });

  it("starts on a copy taken before the rename, as a restore brings it back", async () => {
    const store = storeOf();
    if (store.copy === null) return;
    const { app: older } = await start(store, before);
    await create(older, "o-1", 10);
    await older.runUntilIdle();
    await older.stop();
    for (const database of databases) if (database.isOpen) database.close();
    const backup = store.copy();
    const { app: newer } = await start(store, after);
    await create(newer, "o-2", 2);
    await newer.stop();
    const { app, adapter } = await start(backup, after);
    await command(app, "payOrder", { orderId: "o-1" });
    await app.runUntilIdle();
    expect(await rowsOf(adapter)).toEqual([{ orderId: "o-1", status: "OrderPaid", total: 10 }]);
    expect(await storedOf(adapter)).toEqual(["OrderCreated@1:o-1", "OrderPaid@1:o-1"]);
  });
});

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an app that merged an event type into another, on %s", (_name, storeOf) => {
  it("hands the merged type's events to what reacts to the type it was merged into, and names them so in letters and failures", async () => {
    const store = storeOf();
    const { app: older } = await start(store, beforeMerge);
    await create(older, "o-1", 10);
    await command(older, "payOrder", { orderId: "o-1" });
    await create(older, "o-2", 20);
    failing.add("ledger");
    failing.add("settlements");
    await command(older, "settleOrder", { orderId: "o-2" });
    await older.runUntilIdle({ maxPasses: 3 });
    failing.clear();
    await create(older, "o-3", 30);
    await command(older, "settleOrder", { orderId: "o-3" });
    await older.stop();
    ran.length = 0;

    const { app, adapter } = await start(store, afterMerge());
    const [failure] = await app.subscriberFailures.list();
    expect(failure).toMatchObject({
      subscriber: "projection:settlements",
      eventType: "OrderPaid",
    });
    await app.runUntilIdle();
    // Each policy's checkpoint held: the one named after the settlement takes, under its name,
    // what it had not reached, now every payment.
    expect(
      ran.splice(0).filter((run) => run.startsWith("receipt") || run.startsWith("ledger")),
    ).toEqual(["receipt:OrderPaid:o-3", "ledger:OrderPaid:o-3"]);
    expect(upcast.map(({ type, aggregateId }) => `${type}:${aggregateId}`)).toContain(
      "OrderSettled:o-3",
    );
    const [letter] = await app.deadLetters.list();
    expect(letter).toMatchObject({
      handler: "order.ledgerOnOrderSettled",
      eventType: "OrderPaid",
      aggregateId: "o-2",
    });
    await app.deadLetters.retry(letter?.id ?? "");
    expect(ran.splice(0)).toEqual(["ledger:OrderPaid:o-2"]);
    expect((await rowsOf(adapter)).map(({ orderId, status }) => [orderId, status])).toEqual([
      ["o-1", "OrderPaid"],
      ["o-2", "OrderCreated"],
      ["o-3", "OrderPaid"],
    ]);
    await app.rebuildReadModel("orders");
    expect((await rowsOf(adapter)).map(({ orderId, status }) => [orderId, status])).toEqual([
      ["o-1", "OrderPaid"],
      ["o-2", "OrderPaid"],
      ["o-3", "OrderPaid"],
    ]);
  });

  it("refuses to start with a policy or a projection named after the merged type that names nothing in on", async () => {
    const store = storeOf();
    await expect(start(store, afterMerge(reaction("ledger").module))).rejects.toThrow(
      'aggregates.order.policies.ledgerOnOrderSettled: "OrderSettled" was merged into "OrderPaid" in the aggregate "order", so a policy named after it would react to every OrderPaid, not only those stored as OrderSettled; fold it into the policy that does the same on OrderPaid, if there is one, or make it tell them apart by the payload and export "on" naming "OrderPaid"',
    );
    await expect(start(store, afterMerge(undefined, { project: settled }))).rejects.toThrow(
      `readModels.settlements.projections.order.orderSettled: "OrderSettled" was merged into "OrderPaid" in the aggregate "order", so a projection named after it would project every OrderPaid, not only those stored as OrderSettled; fold it into the read model's projection of OrderPaid, if there is one, or make it tell them apart by the payload and export "on" naming "OrderPaid"`,
    );
  });
});

// An order aggregate whose events, by key, fold as they are, with `upcasts` by event key and the
// keys it retired, and nothing that reacts: what a start records the lineages of.
const lineageApp = ({
  events = [],
  retired = [],
  upcasts = {},
}: {
  readonly events?: readonly string[];
  readonly retired?: readonly string[];
  readonly upcasts?: Readonly<Record<string, object>>;
}): Registry =>
  stamped({
    aggregates: {
      order: {
        state: { initialState: { status: "new", total: 0 } },
        stateFingerprint: "lineage",
        events: Object.fromEntries(events.map((key) => [key, orderPaid])),
        retired: Object.fromEntries(retired.map((key) => [key, { retired: true }])),
        upcasts,
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {},
  } as unknown as Registry);

// The names of the order's lineages the store recorded, `OrderPlaced:OrderCreated:current`.
const lineageNamesOf = async (store: Store): Promise<readonly string[]> =>
  (await (await store.open().createStorage()).eventStore.lineageNames())
    .filter(({ scope }) => scope === "order")
    .map(({ name, identity, role }) => `${name}:${identity}:${role}`)
    .sort();

// The store, with every recording of lineage names kept in `recorded`.
const recording = (store: Store, recorded: unknown[]): Store => ({
  ...store,
  open: () => {
    const adapter = store.open();
    return {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        return {
          ...storage,
          eventStore: {
            ...storage.eventStore,
            recordLineage: (args) => {
              recorded.push(args);
              return storage.eventStore.recordLineage(args);
            },
          },
        };
      },
    };
  },
});

const stopped = async (started: Promise<{ readonly app: BoundaApp<Registry> }>) =>
  (await started).app.stop();

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("the lineages of an app's event types, on %s", (_name, storeOf) => {
  const created = lineageApp({ events: ["orderCreated"] });
  const placed = lineageApp({
    events: ["orderPlaced"],
    upcasts: { orderPlaced: { formerly: ["OrderCreated"] } },
  });

  it("records the names of each lineage at a start that changes them, and nothing at one that changes none", async () => {
    const recorded: unknown[] = [];
    const store = recording(storeOf(), recorded);
    await stopped(start(store, created));
    expect(await lineageNamesOf(store)).toEqual(["OrderCreated:OrderCreated:current"]);
    await stopped(start(store, placed));
    expect(await lineageNamesOf(store)).toEqual([
      "OrderCreated:OrderCreated:former",
      "OrderPlaced:OrderCreated:current",
    ]);
    expect(recorded).toHaveLength(2);
    await stopped(start(store, placed));
    expect(recorded).toHaveLength(2);
  });

  it("refuses a new event under a name another took in formerly, kept apart or deleted, as code from before the rename, and starts the rename back that lists the name it leaves, and the code before it again", async () => {
    const store = storeOf();
    await stopped(start(store, created));
    await stopped(start(store, placed));
    await expect(
      start(store, lineageApp({ events: ["orderPlaced", "orderCreated"] })),
    ).rejects.toThrow(
      'order.OrderCreated, order.OrderPlaced: the store holds "OrderCreated" and "OrderPlaced" as names of one event, so two events cannot take them: keep each in formerly or merged of one event, and give a new event a name the store never held; if this code is older than a rename or a merge of them, deploy the newer code: roll forward, never back',
    );
    await expect(start(store, created)).rejects.toThrow(
      'order.OrderCreated: it takes "OrderCreated", which the store holds as a name of the event "OrderPlaced", which this code does not declare: if OrderCreated is that event renamed back, list "OrderPlaced" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back',
    );
    await stopped(
      start(
        store,
        lineageApp({
          events: ["orderCreated"],
          upcasts: { orderCreated: { formerly: ["OrderPlaced"] } },
        }),
      ),
    );
    expect(await lineageNamesOf(store)).toEqual([
      "OrderCreated:OrderCreated:current",
      "OrderPlaced:OrderCreated:former",
    ]);
    await stopped(start(store, placed));
    expect(await lineageNamesOf(store)).toEqual([
      "OrderCreated:OrderCreated:former",
      "OrderPlaced:OrderCreated:current",
    ]);
  });

  it("refuses a retired type back under its own name, and takes it back under another, then under its own by a rename back", async () => {
    const store = storeOf();
    const noted = lineageApp({ events: ["orderNoted"] });
    await stopped(start(store, noted));
    await stopped(start(store, lineageApp({ retired: ["orderNoted"] })));
    await expect(start(store, noted)).rejects.toThrow(
      'order.OrderNoted: "OrderNoted" was retired, so no event takes its name again: give the event another, with "OrderNoted" in its formerly if it reads the events retired under it',
    );
    await stopped(
      start(
        store,
        lineageApp({
          events: ["orderRemarked"],
          upcasts: { orderRemarked: { formerly: ["OrderNoted"] } },
        }),
      ),
    );
    expect(await lineageNamesOf(store)).toEqual([
      "OrderNoted:OrderNoted:former",
      "OrderRemarked:OrderNoted:current",
    ]);
    await stopped(
      start(
        store,
        lineageApp({
          events: ["orderNoted"],
          upcasts: { orderNoted: { formerly: ["OrderRemarked"] } },
        }),
      ),
    );
    expect(await lineageNamesOf(store)).toEqual([
      "OrderNoted:OrderNoted:current",
      "OrderRemarked:OrderNoted:former",
    ]);
  });

  it("refuses a merged type back as a type of its own or in formerly, and a former name in merged", async () => {
    const store = storeOf();
    const both = lineageApp({ events: ["orderPaid", "orderSettled"] });
    await stopped(start(store, both));
    await stopped(
      start(
        store,
        lineageApp({ events: ["orderPaid"], upcasts: { orderPaid: { merged: ["OrderSettled"] } } }),
      ),
    );
    expect(await lineageNamesOf(store)).toEqual([
      "OrderPaid:OrderPaid:current",
      "OrderSettled:OrderPaid:merged",
    ]);
    await expect(start(store, both)).rejects.toThrow(
      'order.OrderPaid, order.OrderSettled: the store holds "OrderPaid" and "OrderSettled" as names of one event',
    );
    await expect(
      start(
        store,
        lineageApp({
          events: ["orderPaid"],
          upcasts: { orderPaid: { formerly: ["OrderSettled"] } },
        }),
      ),
    ).rejects.toThrow(
      `order.OrderPaid: the store holds "OrderSettled" as merged into "OrderPaid", so it stays in merged: list it there, never in formerly nor as an event's name`,
    );
    const renamed = storeOf();
    await stopped(start(renamed, created));
    await stopped(start(renamed, placed));
    await expect(
      start(
        renamed,
        lineageApp({
          events: ["orderPlaced"],
          upcasts: { orderPlaced: { merged: ["OrderCreated"] } },
        }),
      ),
    ).rejects.toThrow(
      'order.OrderPlaced: the store holds "OrderCreated" as a name of this event itself, not of one merged into it: list it in formerly, not in merged',
    );
  });

  it("starts code from before an event was added again", async () => {
    const store = storeOf();
    const { app: older } = await start(store, created);
    await stopped(start(store, lineageApp({ events: ["orderCreated", "orderPaid"] })));
    await older.stop();
    await stopped(start(store, created));
    expect(await lineageNamesOf(store)).toEqual([
      "OrderCreated:OrderCreated:current",
      "OrderPaid:OrderPaid:current",
    ]);
  });
});
