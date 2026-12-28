import { describe, expect, it } from "vitest";
import type { Adapter, ReadModelStorage } from "../../adapter/adapter.ts";
import { createNodeSqliteAdapter } from "../../adapter/sqlite/node-sqlite.ts";
import type { Logger } from "../../contracts/logger.ts";
import { silentLogger } from "../../contracts/logger.ts";
import type { EventPayloadArgs } from "../../modules/payload.ts";
import type { Registry } from "../../modules/registry.ts";
import type { FieldsArgs } from "../../modules/view.ts";
import { fieldBuilder as f } from "../../modules/view.ts";
import { stamped } from "../../testing/stamped.ts";
import { createApp } from "../app.ts";
import { projectionSubscriberName, tableMark } from "../projection/runner.ts";
import { openedMark } from "./newer-table.ts";
import { takeTables } from "./newer-tables.ts";

const name = "orders";
const subscriber = projectionSubscriberName(name);

const projectionsByEvent = { "order.OrderPlaced": [] };

const withRow = async (): Promise<ReadModelStorage> => {
  const storage = await createNodeSqliteAdapter().adapter.createReadModel<Record<string, unknown>>({
    name,
    fields: { orderId: f.string().primaryKey() },
    logger: silentLogger,
  });
  await storage.table.upsert({ orderId: "o-1" });
  return storage;
};

const told = () => {
  const warnings: unknown[] = [];
  const errors: unknown[] = [];
  const logger: Logger = {
    ...silentLogger,
    error: (_message, fields) => errors.push(fields),
    warn: (_message, fields) => warnings.push(fields),
  };
  return { logger, warnings, errors };
};

describe("takeTables", () => {
  it("empties a table its database says was never opened, and marks it as another table", async () => {
    const storage = await withRow();
    const { logger, warnings } = told();
    await takeTables({ readModels: [{ name, storage, projectionsByEvent }], logger });
    expect(await storage.table.findMany({})).toEqual([]);
    expect(await storage.checkpointStore.get(tableMark(name))).toBeGreaterThan(0);
    expect(warnings).toEqual([{ readModel: name }]);
  });

  it("leaves a table its projection filled", async () => {
    const storage = await withRow();
    await storage.checkpointStore.set(subscriber, 1);
    const { logger, warnings } = told();
    await takeTables({ readModels: [{ name, storage, projectionsByEvent }], logger });
    expect(await storage.table.findMany({})).toEqual([{ orderId: "o-1" }]);
    expect(warnings).toEqual([]);
  });

  it("leaves the rows of a read model without projections, which the app writes itself", async () => {
    const storage = await withRow();
    const { logger, warnings } = told();
    await takeTables({ readModels: [{ name, storage, projectionsByEvent: {} }], logger });
    expect(await storage.table.findMany({})).toEqual([{ orderId: "o-1" }]);
    expect(warnings).toEqual([]);
  });

  it("leaves rows of a table opened before, though its projection stands at the start", async () => {
    const storage = await withRow();
    await storage.checkpointStore.set(openedMark(name), 1);
    const { logger, warnings } = told();
    await takeTables({ readModels: [{ name, storage, projectionsByEvent }], logger });
    expect(await storage.table.findMany({})).toEqual([{ orderId: "o-1" }]);
    expect(warnings).toEqual([]);
  });

  it("only marks an empty table as opened", async () => {
    const storage = await withRow();
    await storage.table.delete({});
    const { logger, warnings } = told();
    await takeTables({ readModels: [{ name, storage, projectionsByEvent }], logger });
    expect(await storage.checkpointStore.list()).toEqual([
      { subscriber: openedMark(name), position: 1 },
    ]);
    expect(warnings).toEqual([]);
  });

  it("leaves what another instance projected between the look and the lock", async () => {
    const storage = await withRow();
    const { logger, warnings } = told();
    const raced: ReadModelStorage = {
      ...storage,
      transact: async (args) => {
        await storage.checkpointStore.set(subscriber, 1);
        return storage.transact(args);
      },
    };
    await takeTables({ readModels: [{ name, storage: raced, projectionsByEvent }], logger });
    expect(await storage.table.findMany({})).toEqual([{ orderId: "o-1" }]);
    expect(await storage.checkpointStore.get(tableMark(name))).toBe(0);
    expect(warnings).toEqual([]);
  });

  it("leaves the rows to the next try when it dies before it commits", async () => {
    const storage = await withRow();
    const dying: ReadModelStorage = {
      ...storage,
      transact: (args) =>
        storage.transact({
          ...args,
          work: async (transaction) => {
            await args.work(transaction);
            throw new Error("killed");
          },
        }),
    };
    const { logger, errors } = told();
    const empty = (over: ReadModelStorage) =>
      takeTables({ readModels: [{ name, storage: over, projectionsByEvent }], logger });
    await empty(dying);
    expect(errors).toEqual([{ readModel: name, error: new Error("killed") }]);
    expect(await storage.table.findMany({})).toEqual([{ orderId: "o-1" }]);
    expect(await storage.checkpointStore.list()).toEqual([]);
    await empty(storage);
    expect(await storage.table.findMany({})).toEqual([]);
  });
});

describe("an app told its database was restored", () => {
  const registry = stamped({
    aggregates: {
      order: {
        state: { initialState: {} },
        events: {
          orderPlaced: {
            payload: ({ z }: EventPayloadArgs) => z.object({ total: z.number() }),
            evolve: () => ({}),
          },
        },
        commands: {},
        policies: {},
        processes: {},
      },
    },
    readModels: {
      [name]: {
        view: {
          fields: ({ f: field }: FieldsArgs) => ({
            orderId: field.string().primaryKey().notPersonal(),
          }),
        },
        projections: { order: { orderPlaced: { project: () => undefined } } },
        queries: {},
        literals: {},
      },
    },
  } as unknown as Registry);

  // As a copy from before the table has it.
  const forgetOpened = async (adapter: Adapter): Promise<void> => {
    const storage = await adapter.createStorage();
    await storage.checkpointStore.remove(openedMark(name));
    await storage.close();
  };

  it("leaves what the app's own SQL wrote before the projection had anything to take, never restored", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const held = () => db.prepare("SELECT * FROM bounda_rm_orders").all();
    const first = await createApp({ registry, config: { storage: adapter } });
    db.exec("INSERT INTO bounda_rm_orders (order_id) VALUES ('o-1')");
    await first.runUntilIdle();
    await first.stop();
    const again = await createApp({ registry, config: { storage: adapter } });
    await again.runUntilIdle();
    await again.stop();
    expect(held()).toEqual([{ order_id: "o-1" }]);
  });

  it("starts though a foreign key of the app's own holds the rows of a newer table, and tells it", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const first = await createApp({ registry, config: { storage: adapter } });
    await first.stop();
    db.exec(`PRAGMA foreign_keys = ON;
      INSERT INTO bounda_rm_orders (order_id) VALUES ('o-1');
      CREATE TABLE notes (order_id TEXT REFERENCES bounda_rm_orders (order_id));
      INSERT INTO notes VALUES ('o-1')`);
    await forgetOpened(adapter);
    const { logger, errors } = told();
    const app = await createApp({
      registry,
      config: { storage: adapter },
      logger,
    });
    await app.stop();
    expect(errors).toEqual([expect.objectContaining({ readModel: name })]);
    expect(db.prepare("SELECT * FROM notes").all()).toHaveLength(1);
  });

  it("opens again a table the restore dropped", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const app = await createApp({ registry, config: { storage: adapter } });
    try {
      db.exec("DROP TABLE bounda_rm_orders");
      await app.restored();
      expect(db.prepare("SELECT * FROM bounda_rm_orders").all()).toEqual([]);
    } finally {
      await app.stop();
    }
  });

  it("empties what it could not empty then on its next pass", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    let failures = 0;
    const failingOnce: Adapter = {
      ...adapter,
      createReadModel: async <Row extends object>(
        args: Parameters<Adapter["createReadModel"]>[0],
      ) => {
        const storage = await adapter.createReadModel<Row>(args);
        return {
          ...storage,
          transact: async (transaction) => {
            if (failures > 0) {
              failures -= 1;
              throw new Error("the database is down");
            }
            return storage.transact(transaction);
          },
        } satisfies ReadModelStorage<Row>;
      },
    };
    const app = await createApp({ registry, config: { storage: failingOnce } });
    const held = () => db.prepare("SELECT * FROM bounda_rm_orders").all();
    try {
      db.exec("INSERT INTO bounda_rm_orders (order_id) VALUES ('o-1')");
      await forgetOpened(adapter);
      failures = 1;
      await app.restored();
      expect(failures).toBe(0);
      expect(held()).toHaveLength(1);
      await app.runUntilIdle();
      expect(held()).toEqual([]);
    } finally {
      await app.stop();
    }
  });
});
