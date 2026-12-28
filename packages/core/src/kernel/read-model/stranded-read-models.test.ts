import { describe, expect, it } from "vitest";
import type { Adapter, ReadModelStorage, Storage } from "../../adapter/adapter.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import { pendingEvent } from "../../adapter/testing/fixtures.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { memory } from "../../memory/index.ts";
import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
} from "../../modules/bounda-events.ts";
import { fieldBuilder as f } from "../../modules/view.ts";
import { LEASE_MS } from "../shared/lease.ts";
import { createRecordingLogger } from "../test-support.ts";
import type { SealedLayout } from "./sealed-rows.ts";
import {
  createStrandedReadModels,
  dropStrandedReadModels,
  KEEP_EVERY_MS,
  keepDeclaredReadModels,
  openDroppedTables,
  STRANDED_GRACE_MS,
  type StrandedDatabase,
  strandedDatabasesOf,
} from "./stranded-read-models.ts";
import { eventMark } from "./stream-marks.ts";

// When `pendingEvent` says every event happened.
const HAPPENED = Date.parse("2026-01-01T00:00:00.000Z");
const DUE = HAPPENED + STRANDED_GRACE_MS;
const FIRST = new Date(HAPPENED);

const claimOf = (table: string): string => `read-models:claimed:rm_${table}`;

const fields = { orderId: f.string().primaryKey() };
const layout = { stored: fields } as unknown as SealedLayout;

const open = (adapter: Adapter, name: string): Promise<ReadModelStorage> =>
  adapter.createReadModel({ name, fields, logger: silentLogger });

// A table with a row of it, projected up to `position`.
const filled = async (
  adapter: Adapter,
  name: string,
  position: number,
): Promise<ReadModelStorage> => {
  const storage = await open(adapter, name);
  await storage.table.insert({ orderId: name });
  await storage.checkpointStore.set(`projection:${name}`, position);
  return storage;
};

const tablesOf = async (adapter: Adapter): Promise<readonly string[]> =>
  (await adapter.inspect()).filter(({ store }) => store === "readModel").map(({ name }) => name);

let appended = 0;
const append = async (storage: Storage, ...types: readonly string[]): Promise<void> => {
  for (const type of types) {
    appended += 1;
    const aggregateId = `a-${appended}`;
    const aggregateType = type === "OrderPlaced" ? "order" : BOUNDA_AGGREGATE;
    await storage.eventStore.append({
      aggregateType,
      aggregateId,
      expectedVersion: 0,
      events: [pendingEvent({ aggregateType, aggregateId, version: 1, type })],
    });
  }
};

interface SetUpArgs {
  // The databases of read models apart from the storage's, by the read models declared in each.
  readonly own?: readonly (readonly [Adapter, readonly string[]])[];
  readonly declared?: readonly string[];
  readonly batchSize?: number;
}

const setUp = async ({ own = [], declared = [], batchSize = 100 }: SetUpArgs = {}) => {
  const adapter = memory();
  const storage = await adapter.createStorage();
  const reads: number[] = [];
  const logs = createRecordingLogger();
  const start = async () => {
    const homes = new Map<string, Adapter>([
      ...declared.map((name) => [name, adapter] as const),
      ...own.flatMap(([database, names]) => names.map((name) => [name, database] as const)),
    ]);
    const readModels = await Promise.all(
      [...homes].map(async ([name, home]) => ({
        name,
        storage: await open(home, name),
        layout,
      })),
    );
    const databases: readonly StrandedDatabase[] = strandedDatabasesOf({
      readModels,
      adapterOf: (name) => homes.get(name) as Adapter,
      storage: { adapter, checkpoints: storage.checkpointStore },
    });
    const events: Pick<EventStore, "readAll" | "lastPosition"> = {
      lastPosition: storage.eventStore.lastPosition,
      readAll: (read) => {
        reads.push(read.afterPosition);
        return storage.eventStore.readAll(read);
      },
    };
    const args = { databases, readModels, events, logger: logs.logger };
    const stranded = createStrandedReadModels({
      ...args,
      checkpoints: storage.checkpointStore,
      batchSize,
    });
    return {
      ...stranded,
      dropAll: () => dropStrandedReadModels(args),
      keepAll: () => keepDeclaredReadModels(args),
      openDropped: () => openDroppedTables(args),
    };
  };
  return {
    adapter,
    storage,
    start,
    reads,
    messages: () => logs.entries.map(({ message }) => message),
  };
};

describe("createStrandedReadModels", () => {
  it.each([PERSONAL_DATA_FORGOTTEN_EVENT, PERSONAL_DATA_REDACTED_EVENT])(
    "drops the table a %s did not reach, once its grace is over, with every row of it",
    async (type) => {
      const { adapter, storage, start, messages } = await setUp({ declared: ["people"] });
      await append(storage, "OrderPlaced", type);
      await filled(adapter, "directory", 1);
      await filled(adapter, "people", 1);
      for (const row of [
        "read-model:table:directory",
        "read-model:sealed-from:directory:order.OrderPlaced",
        "read-model:settled:directory",
        "read-model:table:directoryOfOthers",
      ]) {
        await storage.checkpointStore.set(row, 7);
      }
      const stranded = await start();
      expect(await stranded.sweep(FIRST)).toBe(0);
      expect(await stranded.nextDueAt(new Date(DUE))).toEqual(new Date(DUE));
      expect(await stranded.sweep(new Date(DUE - 1))).toBe(0);
      expect(await tablesOf(adapter)).toHaveLength(2);

      expect(await stranded.sweep(new Date(DUE))).toBe(1);
      expect(await tablesOf(adapter)).toEqual(["bounda_rm_people"]);
      expect(await storage.checkpointStore.list()).toEqual([
        { subscriber: "projection:people", position: 1 },
        { subscriber: "read-model:table:directoryOfOthers", position: 7 },
        { subscriber: claimOf("directory"), position: 1 },
        { subscriber: "rebuilding:directory", position: 1 },
      ]);
      expect(messages()).toEqual([
        "table of a read model no longer declared dropped: a forgetting or a correction did not reach it",
      ]);
      expect(await stranded.nextDueAt(new Date(DUE))).toBeNull();
      expect(await stranded.sweep(new Date(DUE + 1))).toBe(0);
    },
  );

  it("leaves a table every forgetting reached, and one that holds nothing", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, PERSONAL_DATA_FORGOTTEN_EVENT, "OrderPlaced");
    await filled(adapter, "reached", 1);
    await filled(adapter, "empty", 0);
    const stranded = await start();
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    expect(await tablesOf(adapter)).toHaveLength(2);
    expect(await stranded.nextDueAt(new Date(DUE))).toBeNull();

    await append(storage, PERSONAL_DATA_FORGOTTEN_EVENT);
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    expect(await stranded.sweep(new Date(DUE + STRANDED_GRACE_MS))).toBe(1);
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_empty"]);
  });

  it("drops only an hour after its claim, however old the forgetting, unless its code withdraws it", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await filled(adapter, "directory", 1);
    const newer = await start();
    const late = DUE + 10 * STRANDED_GRACE_MS;
    expect(await newer.sweep(new Date(late))).toBe(0);
    expect(await newer.nextDueAt(new Date(DUE))).toEqual(new Date(late + STRANDED_GRACE_MS));

    const readModels = [{ name: "directory", storage: await open(adapter, "directory"), layout }];
    const older = createStrandedReadModels({
      databases: strandedDatabasesOf({
        readModels,
        adapterOf: () => adapter,
        storage: { adapter, checkpoints: storage.checkpointStore },
      }),
      readModels,
      logger: silentLogger,
      events: storage.eventStore,
      checkpoints: storage.checkpointStore,
      batchSize: 10,
    });
    await older.keep(new Date(late));
    expect(await storage.checkpointStore.get(claimOf("directory"))).toBe(0);
    await storage.checkpointStore.set(claimOf("directory"), late);
    await older.keep(new Date(late + KEEP_EVERY_MS - 1));
    expect(await storage.checkpointStore.get(claimOf("directory"))).toBe(late);
    await older.keep(new Date(late + KEEP_EVERY_MS));

    const again = late + STRANDED_GRACE_MS;
    expect(await newer.sweep(new Date(again))).toBe(0);
    expect(await newer.sweep(new Date(again + STRANDED_GRACE_MS - 1))).toBe(0);
    expect(await newer.sweep(new Date(again + STRANDED_GRACE_MS))).toBe(1);
  });

  it("claims anew a table that moved since, which code that never withdraws a claim fills", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, "OrderPlaced", "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await filled(adapter, "directory", 1);
    const stranded = await start();
    await stranded.sweep(FIRST);
    await storage.checkpointStore.set("projection:directory", 2);
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    expect(await stranded.sweep(new Date(DUE + STRANDED_GRACE_MS))).toBe(1);
  });

  it("judges a table by the last of the names that shared it, and forgets them all", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT, "OrderPlaced");
    await filled(adapter, "customerUrl", 3);
    await storage.checkpointStore.set("projection:customerURL", 1);
    // Two more that never projected anything.
    await storage.checkpointStore.set("projection:CustomerUrl", 0);
    await storage.checkpointStore.set("projection:CustomerURL", 0);
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    await append(storage, PERSONAL_DATA_FORGOTTEN_EVENT);
    await stranded.sweep(new Date(DUE));
    expect(await stranded.sweep(new Date(DUE + STRANDED_GRACE_MS))).toBe(1);
    const rows = (await storage.checkpointStore.list()).map(({ subscriber }) => subscriber);
    expect(rows.filter((row) => row.startsWith("projection:"))).toEqual([]);
  });

  it("is due at once for a forgetting no sweep saw, and only while a table is stranded", async () => {
    const { adapter, storage, start } = await setUp({ batchSize: 3 });
    const now = new Date(DUE);
    await append(storage, "OrderPlaced");
    expect(await (await start()).nextDueAt(now)).toBeNull();
    await filled(adapter, "directory", 1);
    const stranded = await start();
    expect(await stranded.nextDueAt(now)).toEqual(now);
    await stranded.sweep(now);
    expect(await stranded.nextDueAt(now)).toBeNull();
    await append(storage, "OrderPlaced", "OrderPlaced");
    expect(await stranded.nextDueAt(now)).toBeNull();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    expect(await stranded.nextDueAt(now)).toEqual(now);
    await stranded.sweep(now);
    const due = new Date(DUE + STRANDED_GRACE_MS);
    expect(await stranded.nextDueAt(now)).toEqual(due);
    // A host that slept since finds it again.
    const woken = await start();
    expect(await woken.nextDueAt(now)).toEqual(now);
    await woken.sweep(now);
    expect(await woken.nextDueAt(now)).toEqual(due);
  });

  it("lets a claim go once the code that declares the table projected it past the forgetting", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT, "OrderPlaced");
    await filled(adapter, "directory", 1);
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await storage.checkpointStore.get(claimOf("directory"))).toBe(HAPPENED);
    await storage.checkpointStore.set("projection:directory", 3);
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    expect(await storage.checkpointStore.get(claimOf("directory"))).toBe(0);
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_directory"]);
  });

  it.each(["projected on", "withdrawn"])(
    "leaves a table %s between its look and the drop",
    async (how) => {
      const { adapter, storage } = await setUp();
      await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
      await filled(adapter, "directory", 1);
      const racing: Adapter = {
        ...adapter,
        dropReadModel: async (args) => {
          if (how === "withdrawn") await storage.checkpointStore.remove(claimOf("directory"));
          else await storage.checkpointStore.set("projection:directory", 2);
          return adapter.dropReadModel(args);
        },
      };
      const stranded = createStrandedReadModels({
        databases: strandedDatabasesOf({
          readModels: [],
          adapterOf: () => racing,
          storage: { adapter: racing, checkpoints: storage.checkpointStore },
        }),
        readModels: [],
        logger: silentLogger,
        events: storage.eventStore,
        checkpoints: storage.checkpointStore,
        batchSize: 10,
      });
      await stranded.sweep(FIRST);
      expect(await stranded.sweep(new Date(DUE))).toBe(0);
      expect(await tablesOf(adapter)).toEqual(["bounda_rm_directory"]);
    },
  );

  it("leaves the table a declared read model shares under another spelling", async () => {
    const { adapter, storage, start } = await setUp({ declared: ["customerUrl"] });
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await storage.checkpointStore.set("projection:customerURL", 1);
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    await stranded.dropAll();
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_customer_url"]);
  });

  it("drops the shadow a paused rebuild left behind the forgetting, though its table is past it", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await filled(adapter, "directory", 2);
    const progress = "rebuild:directory:0001";
    const rebuild = await adapter.rebuildReadModel({
      name: "directory",
      fields,
      logger: silentLogger,
      progress,
    });
    await rebuild.transact(async ({ table, checkpointStore }) => {
      await table.insert({ orderId: "1" });
      await checkpointStore.set(progress, 1);
    });
    await rebuild.pause();
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await stranded.sweep(new Date(DUE))).toBe(1);
    expect(await tablesOf(adapter)).toEqual([]);
    await expect(rebuild.transact(async () => undefined)).rejects.toThrow("rebuild");
  });

  it("reads a long stream in slices, and never again what an earlier start read", async () => {
    const { adapter, storage, start, reads } = await setUp({ batchSize: 2 });
    await append(storage, ...Array.from({ length: 25 }, () => "OrderPlaced"));
    await filled(adapter, "directory", 1);
    const first = await start();
    const now = new Date(DUE);
    expect(await first.sweep(now)).toBe(1);
    expect(await first.nextDueAt(new Date(DUE))).toEqual(now);
    expect(reads.at(-1)).toBe(19);
    reads.length = 0;
    const second = await start();
    expect(await second.sweep(now)).toBe(0);
    expect(reads).toEqual([21, 23, 25]);
    expect(await second.nextDueAt(new Date(DUE))).toBeNull();
    reads.length = 0;
    expect(await second.sweep(now)).toBe(0);
    expect(reads).toEqual([]);

    await append(storage, PERSONAL_DATA_FORGOTTEN_EVENT);
    expect(await second.sweep(now)).toBe(0);
    expect(await second.sweep(new Date(DUE + STRANDED_GRACE_MS))).toBe(1);
    expect(reads).toEqual([25]);
    // Nothing stands at the position any more, so the next sweep lets its row go.
    await append(storage, "OrderPlaced");
    await (await start()).sweep(now);
    expect((await storage.checkpointStore.list()).map(({ subscriber }) => subscriber)).toEqual([
      claimOf("directory"),
      "rebuilding:directory",
    ]);
  });

  it("drops the table left in a database of read models, and none of another stream", async () => {
    const reports = memory();
    const { storage, start } = await setUp({ own: [[reports, ["people"]]] });
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    const [placed] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    const { checkpointStore } = await filled(reports, "directory", 1);
    await checkpointStore.set("restore:event:projection:directory", eventMark(placed?.id ?? ""));
    await filled(reports, "ofAnotherApp", 1);
    await checkpointStore.set("restore:event:projection:ofAnotherApp", eventMark("another"));
    await filled(reports, "unmarked", 1);
    // How far each reached, which only the one dropped loses.
    for (const name of ["directory", "ofAnotherApp"]) {
      await storage.checkpointStore.set(`restore:reached:projection:${name}`, 1);
    }
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await stranded.sweep(new Date(DUE))).toBe(1);
    expect(await storage.checkpointStore.list()).toContainEqual({
      subscriber: "restore:reached:projection:ofAnotherApp",
      position: 1,
    });
    expect(await storage.checkpointStore.get("restore:reached:projection:directory")).toBe(0);
    expect(await tablesOf(reports)).toEqual([
      "bounda_rm_of_another_app",
      "bounda_rm_unmarked",
      "bounda_rm_people",
    ]);
  });

  it("drops the table of a read model moved to another database, with no event needed", async () => {
    const reports = memory();
    const { adapter, storage, start } = await setUp({ own: [[reports, ["people"]]] });
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await filled(adapter, "people", 1);
    await filled(reports, "people", 1);
    await storage.checkpointStore.set("restore:reached:projection:people", 1);
    const stranded = await start();
    await stranded.sweep(FIRST);
    await stranded.keep(new Date(DUE - 1));
    expect(await stranded.sweep(new Date(DUE))).toBe(1);
    expect(await tablesOf(adapter)).toEqual([]);
    expect(await tablesOf(reports)).toEqual(["bounda_rm_people"]);
    expect(await storage.checkpointStore.get("restore:reached:projection:people")).toBe(1);
  });

  it("leaves in the stream's database what an app of another stream projected there", async () => {
    const { adapter, storage, start, messages } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    const { checkpointStore } = await filled(adapter, "ofAnotherApp", 1);
    await checkpointStore.set("restore:event:projection:ofAnotherApp", eventMark("another"));
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    await stranded.dropAll();
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_of_another_app"]);
    expect(messages()).toEqual([
      "table of a read model this code does not declare left: nothing says it was projected from this stream. If no other app keeps it, drop it by hand: no forgetting reaches it",
      "table of a read model no longer declared left: nothing says it is of this tenant. Drop it by hand if it is",
    ]);
  });

  it("leaves one whose mark names an event and whose table projected none", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    const [placed] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    const { checkpointStore } = await open(adapter, "halfway");
    await checkpointStore.set("restore:event:projection:halfway", eventMark(placed?.id ?? ""));
    await checkpointStore.set("rebuild:halfway:0001", 1);
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_halfway"]);
  });

  it("goes on past a table it cannot drop, and tries it again", async () => {
    const { adapter, storage, start, messages } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await filled(adapter, "first", 1);
    await filled(adapter, "second", 1);
    const { dropReadModel } = adapter;
    let failing = true;
    Object.assign(adapter, {
      dropReadModel: (args: Parameters<typeof dropReadModel>[0]) =>
        failing && args.name === "first"
          ? Promise.reject(new Error("locked"))
          : dropReadModel(args),
    });
    const stranded = await start();
    await stranded.sweep(FIRST);
    expect(await stranded.sweep(new Date(DUE))).toBe(1);
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_first"]);
    expect(messages()).toContain(
      "the table of a read model no longer declared could not be dropped",
    );
    failing = false;
    expect(await stranded.sweep(new Date(DUE + STRANDED_GRACE_MS))).toBe(1);
    expect(await tablesOf(adapter)).toEqual([]);
  });

  it("goes on to the next database past one that does not answer", async () => {
    const [down, reports] = [memory(), memory()];
    const { storage, start, messages } = await setUp({
      own: [
        [down, ["orders"]],
        [reports, ["people"]],
      ],
    });
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    const [placed] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    const { checkpointStore } = await filled(reports, "directory", 1);
    await checkpointStore.set("restore:event:projection:directory", eventMark(placed?.id ?? ""));
    await checkpointStore.set(claimOf("people"), HAPPENED);
    const starting = await start();
    const orders = await open(down, "orders");
    Object.assign(orders.checkpointStore, { list: () => Promise.reject(new Error("down")) });
    await starting.sweep(FIRST);
    await starting.keep(FIRST);
    expect(await checkpointStore.get(claimOf("people"))).toBe(0);
    expect(await starting.sweep(new Date(DUE))).toBe(1);
    expect(await tablesOf(reports)).toEqual(["bounda_rm_people"]);
    expect(messages()).toContain(
      "what other code claimed of the read models could not be withdrawn",
    );
  });

  it("logs a store that does not answer, and tries again", async () => {
    const { adapter, storage, start, messages } = await setUp({ declared: ["people"] });
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await filled(adapter, "directory", 1);
    const stranded = await start();
    await stranded.sweep(FIRST);
    const { list } = storage.checkpointStore;
    Object.assign(storage.checkpointStore, { list: () => Promise.reject(new Error("down")) });
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    expect(await stranded.nextDueAt(new Date(DUE))).toEqual(new Date(DUE + LEASE_MS));
    await stranded.keep(new Date(DUE));
    expect(messages()).toEqual([
      "the tables of read models no longer declared could not be checked",
      "what other code claimed of the read models could not be withdrawn",
    ]);
    Object.assign(storage.checkpointStore, { list });
    expect(await stranded.sweep(new Date(DUE + LEASE_MS))).toBe(1);
  });

  it("wakes a host again soon while its store does not answer", async () => {
    const { storage, start, messages } = await setUp();
    const stranded = await start();
    const down = () => Promise.reject(new Error("down"));
    Object.assign(storage.checkpointStore, { list: down });
    expect(await stranded.nextDueAt(new Date(DUE))).toEqual(new Date(DUE + LEASE_MS));
    // A sweep that failed says when, and a later look at the store that fails does not put it off.
    Object.assign(storage.eventStore, { lastPosition: down });
    const failing = await start();
    expect(await failing.sweep(new Date(DUE))).toBe(0);
    expect(await failing.nextDueAt(new Date(DUE + 1))).toEqual(new Date(DUE + LEASE_MS));
    expect(new Set(messages())).toEqual(
      new Set(["the tables of read models no longer declared could not be checked"]),
    );
  });

  it("looks again from the start of what it knew after a restore", async () => {
    const { adapter, storage, start, reads } = await setUp();
    await append(storage, "OrderPlaced", "OrderPlaced");
    await filled(adapter, "directory", 1);
    const stranded = await start();
    await stranded.sweep(new Date(DUE));
    stranded.startOver();
    await stranded.sweep(new Date(DUE));
    expect(reads).toEqual([1, 1]);
  });

  it("claims anew once it starts over, as after a restore, which may have brought back an old claim", async () => {
    const { adapter, storage, start } = await setUp();
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT);
    await filled(adapter, "directory", 1);
    const stranded = await start();
    await stranded.sweep(FIRST);
    stranded.startOver();
    expect(await stranded.sweep(new Date(DUE))).toBe(0);
    expect(await stranded.nextDueAt(new Date(DUE))).toEqual(new Date(DUE + STRANDED_GRACE_MS));
    expect(await stranded.sweep(new Date(DUE + STRANDED_GRACE_MS))).toBe(1);
  });

  it("never drops the table in use when two adapters open one database, a rebuild of it paused", async () => {
    const adapter = memory();
    const twin: Adapter = { ...adapter };
    const storage = await adapter.createStorage();
    const people = await filled(twin, "people", 3);
    await append(storage, "OrderPlaced", PERSONAL_DATA_FORGOTTEN_EVENT, "OrderPlaced");
    await storage.checkpointStore.set("rebuild:people:0001", 1);
    const readModels = [{ name: "people", storage: people, layout }];
    const args = {
      databases: strandedDatabasesOf({
        readModels,
        adapterOf: () => twin,
        storage: { adapter, checkpoints: storage.checkpointStore },
      }),
      readModels,
      events: storage.eventStore,
      logger: silentLogger,
    };
    const stranded = createStrandedReadModels({
      ...args,
      checkpoints: storage.checkpointStore,
      batchSize: 10,
    });
    for (let at = HAPPENED; at < HAPPENED + 4 * STRANDED_GRACE_MS; at += KEEP_EVERY_MS) {
      await stranded.keep(new Date(at));
      expect(await stranded.sweep(new Date(at))).toBe(0);
    }
    await dropStrandedReadModels(args);
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_people"]);
  });
});

describe("keepDeclaredReadModels", () => {
  it.each(["at the start", "while it runs"])(
    "withdraws what was claimed of its read models, and opens again the table a drop took, %s",
    async (when) => {
      const { adapter, storage, start } = await setUp({ declared: ["people", "orders"] });
      const starting = await start();
      for (const name of ["people", "directory"]) {
        await storage.checkpointStore.set(claimOf(name), 1);
      }
      await adapter.dropReadModel({
        name: "people",
        subscriber: "projection:people",
        decide: async () => true,
      });
      expect(await tablesOf(adapter)).toEqual(["bounda_rm_orders"]);
      await (when === "at the start" ? starting.keepAll() : starting.keep(FIRST));
      expect([...(await tablesOf(adapter))].sort()).toEqual([
        "bounda_rm_orders",
        "bounda_rm_people",
      ]);
      expect(await storage.checkpointStore.list()).toEqual([
        { subscriber: claimOf("directory"), position: 1 },
      ]);
    },
  );
});

describe("openDroppedTables", () => {
  it("opens again what was dropped of the read models of each database, leaving the claims", async () => {
    const reports = memory();
    const { adapter, storage, start } = await setUp({
      declared: ["people"],
      own: [[reports, ["moved"]]],
    });
    const stranded = await start();
    for (const name of ["people", "moved"]) {
      await storage.checkpointStore.set(claimOf(name), 1);
      await adapter.dropReadModel({
        name,
        subscriber: `projection:${name}`,
        decide: async () => true,
      });
    }
    await stranded.openDropped();
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_people"]);
    expect(await storage.checkpointStore.get(claimOf("people"))).toBe(1);
  });
});

describe("dropStrandedReadModels", () => {
  it("drops every table not declared, whatever it reached, behind the fence of a forgotten tenant", async () => {
    const reports = memory();
    const { adapter, storage, start } = await setUp({
      declared: ["people"],
      own: [[reports, ["moved"]]],
    });
    await append(storage, "OrderPlaced");
    const [placed] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    await filled(adapter, "directory", 1);
    await filled(adapter, "moved", 1);
    const own = await filled(reports, "older", 1);
    await own.checkpointStore.set("restore:event:projection:older", eventMark(placed?.id ?? ""));
    const stranded = await start();
    const since = "2026-01-01T00:00:00.000Z";
    await storage.fence.set({ state: "forgotten", tenant: "acme", since });
    await own.fence.set({ state: "forgotten", tenant: "acme", since });
    await stranded.dropAll();
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_people"]);
    expect(await tablesOf(reports)).toEqual(["bounda_rm_moved"]);
  });

  it("goes on past one it cannot drop, and says which", async () => {
    const { adapter, storage, start, messages } = await setUp();
    await append(storage, "OrderPlaced");
    await filled(adapter, "first", 1);
    await filled(adapter, "second", 1);
    const { dropReadModel } = adapter;
    Object.assign(adapter, {
      dropReadModel: (args: Parameters<typeof dropReadModel>[0]) =>
        args.name === "first" ? Promise.reject(new Error("held")) : dropReadModel(args),
    });
    await (await start()).dropAll();
    expect(await tablesOf(adapter)).toEqual(["bounda_rm_first"]);
    expect(messages()).toContain(
      "the table of a read model no longer declared could not be dropped, and keeps what it holds of the forgotten tenant",
    );
  });
});
