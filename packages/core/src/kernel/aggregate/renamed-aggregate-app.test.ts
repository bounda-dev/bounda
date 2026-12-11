import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Table } from "../../adapter/storage/table.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import type { RuntimeConfig } from "../../config/types.ts";
import { createFixedClock } from "../../contracts/clock.ts";
import type { StoredDispatch } from "../../contracts/command.ts";
import { ConfigurationError, ValidationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { createSequentialIdGenerator } from "../../contracts/ids.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import type { CommandPayloadArgs, EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import { type FieldsArgs, fieldBuilder } from "../../modules/view.ts";
import { createTestApp } from "../../testing/index.ts";
import { stamped } from "../../testing/stamped.ts";
import { type BoundaApp, createApp } from "../app.ts";

const START = new Date("2026-06-01T00:00:00.000Z");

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

// What the policy reacted to, `OrderPaid:purchase:o-1`; and every fold of a whole stream.
const ran: string[] = [];
const folds: string[] = [];

const view = {
  fields: ({ f }: FieldsArgs) => ({
    orderId: f.string().primaryKey().notPersonal(),
    status: f.string().notPersonal(),
    total: f.number().notPersonal(),
  }),
  holdsPersonalData: false as const,
};

// One aggregate under the name `name`: an order is placed, then paid, and reacted to once paid.
const aggregateOf = (name: string) => ({
  state: { initialState: { status: "new", total: 0 } },
  stateFingerprint: name,
  events: {
    orderPlaced: {
      payload: ({ z, notPersonal }: EventPayloadArgs) =>
        z.object({ total: notPersonal(z.number()) }),
      begin: ({ event }: HandlerArgs) => {
        folds.push(`${name}:${event.aggregateId}`);
        return { status: "placed", total: (event.payload as { total: number }).total };
      },
    },
    orderPaid: { evolve: ({ state }: HandlerArgs) => ({ ...state, status: "paid" }) },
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
        handler: ({ state, events }: HandlerArgs) => {
          if (state.status !== "placed") throw new ValidationError("not payable", []);
          return [events.orderPaid?.()];
        },
      },
    },
  },
  policies: {
    notifyOnOrderPaid: {
      module: {
        handler: ({ event }: HandlerArgs) => {
          ran.push(`${event.type}:${event.aggregateType}:${event.aggregateId}`);
        },
      },
    },
  },
  processes: {},
});

const readModelsOf = (name: string) => ({
  orders: {
    view,
    projections: {
      [name]: {
        orderPlaced: {
          project: async ({ event, table }: { event: StoredEvent; table: Table<OrderRow> }) => {
            const { total } = event.payload as { total: number };
            await table.upsert({ orderId: event.aggregateId, status: event.aggregateType, total });
          },
        },
        orderPaid: {
          project: async ({ event, table }: { event: StoredEvent; table: Table<OrderRow> }) => {
            await table.update({ orderId: event.aggregateId }, { status: `${event.type}` });
          },
        },
      },
    },
    queries: {},
  },
});

// The code before the rename.
const before = stamped({
  aggregates: { order: aggregateOf("order") },
  readModels: readModelsOf("order"),
} as unknown as Registry);

// The code once `order` is `name`, which lists `formerly`: its commands still read the order's id
// from `orderId`.
const renamedTo = (name: string, formerly: readonly string[]) =>
  stamped({
    aggregates: {
      [name]: {
        ...aggregateOf(name),
        state: { initialState: { status: "new", total: 0 }, aggregateId: "orderId", formerly },
      },
    },
    readModels: readModelsOf(name),
  } as unknown as Registry);

const after = renamedTo("purchase", ["order"]);

interface Store {
  readonly open: () => Adapter;
  // An earlier copy of the store, as a restore brings back; `null` where there is none to take.
  readonly copy: (() => Store) | null;
}

const databases: DatabaseSync[] = [];
const directories: string[] = [];
const stops: (() => Promise<void>)[] = [];

afterEach(async () => {
  ran.length = 0;
  folds.length = 0;
  for (const stop of stops.splice(0)) await stop();
  for (const database of databases.splice(0)) if (database.isOpen) database.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const inMemory = (): Store => {
  const adapter = memory();
  return { open: () => adapter, copy: null };
};

const onFile = (): Store => {
  const directory = mkdtempSync(join(tmpdir(), "bounda-renamed-"));
  directories.push(directory);
  const at = (file: string): Store => ({
    open: () => {
      const sqlite = createNodeSqliteAdapter(file);
      databases.push(sqlite.db);
      return sqlite.adapter;
    },
    copy: () => {
      const copied = join(directory, `copy-${Math.random()}.db`);
      copyFileSync(file, copied);
      return at(copied);
    },
  });
  return at(join(directory, "store.db"));
};

// The store as a Bounda that recorded no lineage leaves it, whatever code runs on it.
const unrecorded = (store: Store): Store => ({
  copy: null,
  open: () => {
    const adapter = store.open();
    return {
      ...adapter,
      createStorage: async () => {
        const storage = await adapter.createStorage();
        return {
          ...storage,
          eventStore: { ...storage.eventStore, recordLineage: async () => undefined },
        };
      },
    };
  },
});

// Every event of an aggregate snapshots its stream.
const runtimeOf = (registry: Registry): RuntimeConfig => ({
  policies: { retry: { strategy: "none" } },
  overrides: Object.fromEntries(
    Object.keys(registry.aggregates).map((name) => [name, { snapshot: { every: 1 } }]),
  ),
});

let starts = 0;

const start = async (store: Store, registry: Registry) => {
  starts += 1;
  const adapter = store.open();
  const app = await createApp<Registry>({
    registry,
    config: { storage: adapter, runtime: runtimeOf(registry) },
    ids: createSequentialIdGenerator({ prefix: `app-${starts}` }),
    clock: createFixedClock(START),
    logger: silentLogger,
  });
  stops.push(() => app.stop());
  return { app, adapter };
};

const command = (app: BoundaApp<Registry>, type: string, payload: object) =>
  (app.commands as Record<string, (payload: object) => Promise<StoredDispatch>>)[type]?.(
    payload,
  ) as Promise<StoredDispatch>;

const rowsOf = async (adapter: Adapter): Promise<readonly OrderRow[]> =>
  (
    await adapter.createReadModel<OrderRow>({
      name: "orders",
      fields: view.fields({ f: fieldBuilder }),
      logger: silentLogger,
    })
  ).table.findMany({ orderBy: { field: "orderId", direction: "asc" } });

// The streams as stored: `order:o-1@1`.
const storedOf = async (adapter: Adapter): Promise<readonly string[]> =>
  (await (await adapter.createStorage()).eventStore.readAll({ afterPosition: 0, limit: 100 }))
    .filter(({ aggregateType }) => !aggregateType.startsWith("bounda"))
    .map(({ aggregateType, aggregateId, version }) => `${aggregateType}:${aggregateId}@${version}`);

describe.each([
  ["memory", inMemory],
  ["SQLite file", onFile],
])("an app whose aggregate was renamed, on %s", (_name, storeOf) => {
  it("loads seeded history stored under the former name as the aggregate it is now, and appends to the same stream", async () => {
    const store = storeOf();
    const adapter = store.open();
    const { app } = await createTestApp({
      registry: after,
      adapter,
      now: START,
      events: [
        { aggregateType: "order", aggregateId: "o-1", type: "OrderPlaced", payload: { total: 10 } },
      ],
    });
    stops.push(() => app.stop());
    await command(app, "payOrder", { orderId: "o-1" });
    await command(app, "placeOrder", { orderId: "o-2", total: 7 });
    await app.runUntilIdle();
    expect(await storedOf(adapter)).toEqual(["order:o-1@1", "order:o-1@2", "order:o-2@1"]);
    expect(await rowsOf(adapter)).toEqual([
      { orderId: "o-1", status: "OrderPaid", total: 10 },
      { orderId: "o-2", status: "purchase", total: 7 },
    ]);
    expect(ran).toEqual(["OrderPaid:purchase:o-1"]);
  });

  it("reads what the code before wrote under the name it has now, refolds its snapshots once, and keeps them under the stream's identity", async () => {
    const store = storeOf();
    const first = await start(store, before);
    await command(first.app, "placeOrder", { orderId: "o-1", total: 10 });
    await first.app.runUntilIdle();
    await first.app.stop();
    const marks = await (await first.adapter.createStorage()).eventStore.marksOf();
    folds.length = 0;

    const { app, adapter } = await start(store, after);
    await command(app, "payOrder", { orderId: "o-1" });
    await app.runUntilIdle();
    // The snapshot of the code before was of another state: folded again, then overwritten, so a
    // later load starts from it.
    expect(folds).toContain("purchase:o-1");
    folds.length = 0;
    await expect(command(app, "payOrder", { orderId: "o-1" })).rejects.toThrow(ValidationError);
    expect(folds).toEqual([]);
    await command(app, "placeOrder", { orderId: "o-2", total: 7 });
    await app.runUntilIdle();
    expect(await rowsOf(adapter)).toEqual([
      { orderId: "o-1", status: "OrderPaid", total: 10 },
      { orderId: "o-2", status: "purchase", total: 7 },
    ]);
    expect(ran).toEqual(["OrderPaid:purchase:o-1"]);
    const raw = await adapter.createStorage();
    expect(
      await raw.snapshotStore.get({ aggregateType: "purchase", aggregateId: "o-1" }),
    ).toBeNull();
    expect(
      await raw.snapshotStore.get({ aggregateType: "order", aggregateId: "o-1" }),
    ).toMatchObject({ version: 2 });
    // The marks of each type stay those recorded under the stream's identity.
    expect(await raw.eventStore.marksOf()).toEqual(marks);
    expect(
      (await raw.eventStore.lineageNames())
        .filter(({ kind }) => kind === "aggregate")
        .map(({ name, identity, role }) => `${name}:${identity}:${role}`)
        .sort(),
    ).toEqual(["order:order:former", "purchase:order:current"]);
  });

  it("writes the one stream from the code before and after the rename while both run, and refuses the code before a restart", async () => {
    const store = storeOf();
    const old = await start(store, before);
    await command(old.app, "placeOrder", { orderId: "o-1", total: 10 });
    const renamed = await start(store, after);
    await command(renamed.app, "payOrder", { orderId: "o-1" });
    await expect(command(old.app, "payOrder", { orderId: "o-1" })).rejects.toThrow(ValidationError);
    await command(old.app, "placeOrder", { orderId: "o-2", total: 7 });
    await command(renamed.app, "payOrder", { orderId: "o-2" });
    expect(await storedOf(renamed.adapter)).toEqual([
      "order:o-1@1",
      "order:o-1@2",
      "order:o-2@1",
      "order:o-2@2",
    ]);
    await old.app.stop();
    await expect(start(store, before)).rejects.toThrow(ConfigurationError);
    await expect(start(store, before)).rejects.toThrow(
      /order: it takes "order", which the store holds as a name of the aggregate "purchase", which this code does not declare: .* if this code is older than the rename,/,
    );
  });

  describe("on a store a Bounda that recorded no lineage wrote", () => {
    // The order `o-1`, placed by the code before.
    const placed = async (store: Store): Promise<void> => {
      const old = await start(unrecorded(store), before);
      await command(old.app, "placeOrder", { orderId: "o-1", total: 10 });
      await old.app.stop();
    };

    it.each([
      ["order", ["sale"]],
      ["purchase", ["sale", "order"]],
    ])(
      "reads as %s, formerly %j, the streams kept under the one name of it the store holds streams under, and records that name as its identity",
      async (name, formerly) => {
        const store = storeOf();
        await placed(store);
        const { app, adapter } = await start(store, renamedTo(name, formerly));
        await command(app, "payOrder", { orderId: "o-1" });
        await expect(command(app, "payOrder", { orderId: "o-1" })).rejects.toThrow(ValidationError);
        await app.runUntilIdle();
        expect(await storedOf(adapter)).toEqual(["order:o-1@1", "order:o-1@2"]);
        expect(ran).toEqual([`OrderPaid:${name}:o-1`]);
        expect(
          (await (await adapter.createStorage()).eventStore.lineageNames())
            .filter(({ kind }) => kind === "aggregate")
            .map(({ name: of, identity }) => `${of}:${identity}`)
            .sort(),
        ).toEqual([name, ...formerly].map((of) => `${of}:order`).sort());
      },
    );

    it("refuses to start an aggregate whose names the store holds two sets of streams under, as when it was renamed without formerly before", async () => {
      const store = storeOf();
      await placed(store);
      // The code renamed `order` to `sale` without listing `order`, and placed `o-2`.
      await (await unrecorded(store).open().createStorage()).eventStore.append({
        aggregateType: "sale",
        aggregateId: "o-2",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateType: "sale", aggregateId: "o-2", version: 1 })],
      });
      await expect(start(store, renamedTo("sale", ["order"]))).rejects.toThrow(
        'The store holds events this code does not account for:\n- sale: the store holds streams under "order" and "sale", and has recorded no name of this aggregate: they are the streams of different aggregates, not of one renamed. Take out of formerly each name whose streams it does not read, and retire that aggregate: a folder of its name holding only its state.ts, exporting `export const retired = true`',
      );
    });
  });

  it.runIf(storeOf().copy !== null)(
    "starts the renamed code on an earlier copy of the store, which recorded no lineage of its own",
    async () => {
      const store = storeOf();
      const first = await start(store, before);
      await command(first.app, "placeOrder", { orderId: "o-1", total: 10 });
      await first.app.stop();
      for (const database of databases) if (database.isOpen) database.close();
      const copy = (store.copy as () => Store)();
      const renamed = await start(store, after);
      await command(renamed.app, "payOrder", { orderId: "o-1" });
      await renamed.app.stop();

      const restored = await start(copy, after);
      await command(restored.app, "payOrder", { orderId: "o-1" });
      expect(await storedOf(restored.adapter)).toEqual(["order:o-1@1", "order:o-1@2"]);
    },
  );
});
