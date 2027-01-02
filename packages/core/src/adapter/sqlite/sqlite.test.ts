/// <reference types="node" />
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { ConfigurationError, RebuildSupersededError } from "../../contracts/errors.ts";
import { silentLogger } from "../../contracts/logger.ts";
import { type FieldsRecord, fieldBuilder as f } from "../../modules/view.ts";
import type { Adapter } from "../adapter.ts";
import type { SqlDatabase } from "../sql/database.ts";
import { tableNameFor } from "../sql/identifiers.ts";
import type { SqlFragment } from "../sql/query-builder.ts";
import type { SqlExecutor } from "../sql/sql-table.ts";
import { DEFAULT_PERSONAL_CATEGORY, type KeyedPerson } from "../storage/personal-key-store.ts";
import {
  testKeyedPerson as held,
  testPersonalKey as key,
  testAnswer,
  testCommand,
  testContext,
  testDeadLetter,
} from "../testing/fixtures.ts";
import {
  acceptedDeclarationStoreContract,
  accessLogContract,
  appReaderContract,
  type ContractRow,
  checkpointStoreContract,
  contractFields,
  copiedValuesContract,
  deadLetterRetentionContract,
  deadLetterStoreContract,
  eventStoreContract,
  forgetLedgerContract,
  idempotencyStoreContract,
  inboxLedgerContract,
  inspectionContract,
  keptProcessStateContract,
  keptValuesContract,
  latestSchemaContract,
  pendingEvent,
  personalDataExportContract,
  personalKeyStoreContract,
  personStoreContract,
  readModelRebuildContract,
  readModelTransactionContract,
  recipientStoreContract,
  replaySqliteSchemas,
  restrictedReadsContract,
  restrictedSqlContract,
  schedulerContract,
  snapshotStoreContract,
  storageSchemaContract,
  storageTransactionContract,
  subscriberFailureRetentionContract,
  subscriberFailureStoreContract,
  tableContract,
  tenancyContract,
  tenantExportContract,
  tenantFenceContract,
  tenantKeyStoreContract,
  viewContract,
  withinTransactionContract,
} from "../testing/index.ts";
import { createSqliteEventStore } from "./event-store.ts";
import { createSqliteAdapter } from "./index.ts";
import { createNodeSqliteAdapter } from "./node-sqlite.ts";
import { storageTablesFor } from "./schema.ts";

const {
  events: table,
  eventTypes,
  eventMarks,
  lineageNames,
  personalKeys,
  restrictions,
} = storageTablesFor("bounda_");
const eventTables = { table, eventTypes, eventMarks, lineageNames, personalKeys, restrictions };

const bind = (params: readonly unknown[]): SQLInputValue[] =>
  params.map((value) => (typeof value === "boolean" ? Number(value) : value)) as SQLInputValue[];

// `batches`, when given, gives the transactions a batch and records each it runs; a statement that
// `failing` names throws, wherever it runs.
const nodeSqlite = (
  db = new DatabaseSync(":memory:"),
  tablePrefix = "bounda_",
  statements: string[] = [],
  {
    batches,
    failing = () => false,
  }: { batches?: string[][]; failing?: (sql: string) => boolean } = {},
) => {
  const fail = (sql: string): void => {
    if (failing(sql)) throw new Error(`refused: ${sql}`);
  };
  const executor: SqlExecutor = {
    run: async (sql, params) => {
      statements.push(sql);
      fail(sql);
      db.prepare(sql).run(...bind(params));
    },
    all: async (sql, params) => {
      statements.push(sql);
      return db.prepare(sql).all(...bind(params)) as Record<string, unknown>[];
    },
  };
  let queue: Promise<unknown> = Promise.resolve();
  const database: SqlDatabase = {
    ...executor,
    write: (work) => {
      const next = queue.then(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = await work({
            ...executor,
            raw: db,
            ...(batches === undefined
              ? {}
              : {
                  batch: async (fragments: readonly SqlFragment[]) => {
                    batches.push(fragments.map(({ sql }) => sql));
                    for (const { sql, params } of fragments) await executor.run(sql, params);
                  },
                }),
          });
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
      queue = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
  };
  let uses = 0;
  const adapter = createSqliteAdapter({
    name: "node-sqlite",
    options: { tablePrefix },
    tablePrefix,
    acquire: () => {
      uses += 1;
      return { db: database, raw: db };
    },
    release: async () => {
      uses -= 1;
    },
  });
  return { adapter, db, database, uses: () => uses };
};

const storage = () => nodeSqlite().adapter.createStorage();

const recordingLogger = () => {
  const logs: unknown[] = [];
  return {
    logs,
    logger: {
      ...silentLogger,
      info: (message: string, fields?: unknown) => {
        logs.push([message, fields]);
      },
    },
  };
};

const tableNames = (db: DatabaseSync, prefix: string): unknown[] =>
  db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE ? ORDER BY name")
    .all(`${prefix}%`)
    .map((row) => row.name);

describe("the SQLite stores on node:sqlite", () => {
  eventStoreContract({ create: storage });
  personalDataExportContract({ create: async () => nodeSqlite().adapter });
  tenantExportContract({ create: async () => nodeSqlite().adapter });
  let databases = 0;
  // Each told from the others by its options, as databases in different files are.
  const apart = (adapter: Adapter, database: number): Adapter => ({
    ...adapter,
    options: { database },
    readOnly: () => apart(adapter.readOnly(), database),
  });
  appReaderContract({
    create: async () => {
      databases += 1;
      return apart(nodeSqlite().adapter, databases);
    },
  });
  deadLetterRetentionContract({ create: async () => nodeSqlite().adapter });
  subscriberFailureRetentionContract({ create: async () => nodeSqlite().adapter });
  accessLogContract({ create: async () => nodeSqlite().adapter });
  withinTransactionContract({ create: async () => nodeSqlite().adapter });
  checkpointStoreContract({ create: async () => (await storage()).checkpointStore });
  inboxLedgerContract({ create: async () => (await storage()).inboxLedger });
  deadLetterStoreContract({ create: storage });
  schedulerContract({ create: async () => (await storage()).scheduler });
  idempotencyStoreContract({ create: storage });
  snapshotStoreContract({ create: storage });
  storageTransactionContract({ create: storage });
  personalKeyStoreContract({ create: async () => storage() });
  personStoreContract({ create: async () => (await storage()).persons });
  recipientStoreContract({ create: storage });
  tenancyContract({ create: storage });
  it("tells a tenant key store by its adapter's kind and options, and one in the process alone by its adapter", async () => {
    const { database, db } = nodeSqlite();
    const adapterOf = (ephemeral: boolean) =>
      createSqliteAdapter({
        name: "node-sqlite",
        options: { tablePrefix: "bounda_" },
        tablePrefix: "bounda_",
        acquire: () => ({ db: database, raw: db }),
        release: async () => undefined,
        ephemeral,
      });
    const idOf = async (adapter: ReturnType<typeof adapterOf>) =>
      (await adapter.createTenantKeyStore()).storeId;
    const named = await idOf(adapterOf(false));
    expect(named).toBeDefined();
    expect(await idOf(adapterOf(false))).toBe(named);
    const own = adapterOf(true);
    const ownId = await idOf(own);
    expect(ownId).toBeDefined();
    expect(await idOf(own)).toBe(ownId);
    expect(await idOf(adapterOf(true))).not.toBe(ownId);
    expect(ownId).not.toBe(named);
  });

  let keyStores = 0;
  // Options that tell each database apart, as a path does.
  tenantKeyStoreContract({
    create: () => {
      keyStores += 1;
      return nodeSqlite(undefined, `keys${keyStores}_`).adapter.createTenantKeyStore();
    },
  });
  inspectionContract({ create: async () => nodeSqlite().adapter });
  subscriberFailureStoreContract({ create: storage });
  acceptedDeclarationStoreContract({ create: storage });
  forgetLedgerContract({
    create: async () => {
      const { adapter } = nodeSqlite();
      return (tenant) => adapter.createForgetLedger({ tenant });
    },
  });
  tenantFenceContract({ create: async () => nodeSqlite().adapter });
  tableContract({
    create: async () =>
      (
        await nodeSqlite().adapter.createReadModel<ContractRow>({
          name: "orderSummary",
          fields: contractFields,
          logger: silentLogger,
        })
      ).table,
  });
  viewContract({ create: async () => nodeSqlite().adapter });
  readModelRebuildContract({ create: async () => nodeSqlite().adapter });
  readModelTransactionContract({
    create: async () => nodeSqlite().adapter,
    locking: "single-writer",
  });
  restrictedReadsContract({ create: async () => nodeSqlite().adapter });
  copiedValuesContract({ create: async () => nodeSqlite().adapter });
  keptProcessStateContract({ create: async () => nodeSqlite().adapter });
  keptValuesContract({
    create: async () => ({
      storage: nodeSqlite().adapter,
      table: (readModel) => tableNameFor({ prefix: "bounda_", readModel }),
    }),
  });
  restrictedSqlContract({
    create: async () => ({
      storage: nodeSqlite().adapter,
      table: (readModel) => tableNameFor({ prefix: "bounda_", readModel }),
      raw: async (driver, sql) =>
        (driver as DatabaseSync).prepare(sql).all() as Record<string, unknown>[],
    }),
  });
  latestSchemaContract({
    create: async () => {
      const { adapter, db, database } = nodeSqlite();
      return {
        adapter,
        prefix: "bounda_",
        execute: async (statement) => db.prepare(statement).all() as Record<string, unknown>[],
        replay: () => replaySqliteSchemas({ db: database, prefix: "bounda_" }),
      };
    },
    dialect: "sqlite",
  });
  storageSchemaContract({
    create: async () => {
      const { adapter, db } = nodeSqlite();
      return {
        adapter,
        prefix: "bounda_",
        execute: async (statement) => db.prepare(statement).all() as Record<string, unknown>[],
      };
    },
    dialect: "sqlite",
  });
});

describe("the store a SQLite forget ledger tells", () => {
  it("is one for every adapter of one file, whichever tenant, and another for another file", async () => {
    const directory = await mkdtemp(join(tmpdir(), "bounda-store-id-"));
    const adapters = [
      createNodeSqliteAdapter(join(directory, "a.db")),
      createNodeSqliteAdapter(join(directory, "a.db")),
      createNodeSqliteAdapter(join(directory, "b.db")),
    ];
    try {
      const [first, second, other] = await Promise.all(
        adapters.map(
          async ({ adapter }, index) =>
            (await adapter.createForgetLedger({ tenant: `t-${index}` })).storeId,
        ),
      );
      expect(first).toBeDefined();
      expect(second).toBe(first);
      expect(other).not.toBe(first);
    } finally {
      for (const { db } of adapters) db.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("the person index of the SQLite stores", () => {
  const indexed = (db: DatabaseSync): unknown[] =>
    db
      .prepare('SELECT "person", "store", "row" FROM "bounda_person_rows" ORDER BY 1, 2, 3')
      .all()
      .map((row) => [row.person, row.store, row.row]);

  it("keeps who each row names as its persons say, from its first write to its removal", async () => {
    const { adapter, db } = nodeSqlite();
    const storage = await adapter.createStorage();
    await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, key("1"));
    await storage.personalKeys.add("c-2", DEFAULT_PERSONAL_CATEGORY, key("2"));
    await storage.snapshotStore.put({
      aggregateType: "customer",
      aggregateId: "c-1",
      version: 1,
      fingerprint: "s",
      state: "{}",
      persons: [held("c-1", "1"), held("c-1", null)],
    });
    await storage.idempotencyStore.put({
      key: "i",
      answer: testAnswer("1"),
      expiresAt: "2026-01-02T00:00:00.000Z",
      persons: [held("c-2", "2")],
      now: new Date("2026-01-01T00:00:00.000Z"),
    });
    const schedule = (persons: readonly KeyedPerson[]) =>
      storage.scheduler.schedule({
        dedupeKey: "s",
        command: testCommand("1"),
        executeAt: new Date("2026-01-01T00:00:00.000Z"),
        scheduledAt: new Date("2026-01-01T00:00:00.000Z"),
        context: testContext,
        persons,
      });
    await schedule([held("c-1", "1")]);
    await storage.deadLetterStore.add({
      ...testDeadLetter("d"),
      kind: "scheduled",
      persons: [held("c-1", "1"), held("c-2", "2")],
    });
    await storage.deadLetterStore.add(testDeadLetter("unnamed"));
    expect(indexed(db)).toEqual([
      ["c-1", "dead_letters", '["d"]'],
      ["c-1", "scheduled_commands", '["s"]'],
      ["c-1", "snapshots", '["customer","c-1"]'],
      ["c-2", "dead_letters", '["d"]'],
      ["c-2", "idempotency_keys", '["i"]'],
    ]);

    await schedule([held("c-2", "2")]);
    await storage.deadLetterStore.updateStatus("d", "retried", new Date());
    expect(indexed(db)).toContainEqual(["c-2", "scheduled_commands", '["s"]']);
    expect(indexed(db)).not.toContainEqual(["c-1", "scheduled_commands", '["s"]']);
    expect(indexed(db)).toContainEqual(["c-1", "dead_letters", '["d"]']);

    await storage.snapshotStore.remove({ aggregateType: "customer", aggregateId: "c-1" });
    await storage.idempotencyStore.purge({ now: new Date("2026-01-03T00:00:00.000Z") });
    await storage.scheduler.cancel("s");
    await storage.deadLetterStore.remove("d");
    expect(indexed(db)).toEqual([]);
  });

  it("rewrites a row's references when its persons are written again, whatever writes them", async () => {
    const { adapter, db } = nodeSqlite();
    const storage = await adapter.createStorage();
    await storage.deadLetterStore.add({ ...testDeadLetter("d"), persons: [held("c-1", "1")] });
    db.prepare('UPDATE "bounda_dead_letters" SET "persons" = ? WHERE "id" = ?').run(
      JSON.stringify([held("c-2", "2"), held("c-3", "3")]),
      "d",
    );
    expect(indexed(db)).toEqual([
      ["c-2", "dead_letters", '["d"]'],
      ["c-3", "dead_letters", '["d"]'],
    ]);
    expect(
      (await storage.deadLetterStore.listByPerson({ person: "c-3" })).map(({ id }) => id),
    ).toEqual(["d"]);
    expect(await storage.deadLetterStore.listByPerson({ person: "c-1" })).toEqual([]);
  });

  // The query plan of every statement `work` prepares.
  const plansOf = async (
    db: DatabaseSync,
    work: () => Promise<unknown>,
  ): Promise<readonly (readonly [string, readonly string[]])[]> => {
    const prepare = db.prepare.bind(db);
    const seen: string[] = [];
    db.prepare = (sql: string) => {
      seen.push(sql);
      return prepare(sql);
    };
    try {
      await work();
    } finally {
      db.prepare = prepare;
    }
    return seen.map((sql) => [
      sql,
      prepare(`EXPLAIN QUERY PLAN ${sql}`)
        .all()
        .map((row) => String(row.detail)),
    ]);
  };

  // A row's own `persons`, or the fingerprints a forget keeps, are read through `json_each`, a scan
  // of the one value it is given, never of a store.
  const scans = (plan: readonly string[]): readonly string[] =>
    plan.filter((step) => step.startsWith("SCAN") && !step.includes("VIRTUAL TABLE"));

  it("finds the rows that name a person by index, never reading every row of a store", async () => {
    const { adapter, db } = nodeSqlite();
    const storage = await adapter.createStorage();
    const plans = await plansOf(db, async () => {
      await storage.snapshotStore.forget("c-1");
      await storage.idempotencyStore.forget("c-1");
      await storage.scheduler.listByPerson({ person: "c-1" });
      await storage.scheduler.forget("c-1");
      await storage.deadLetterStore.listByPerson({ person: "c-1" });
      await storage.deadLetterStore.forget("c-1");
    });
    const lookups = plans.filter(([sql]) => sql.includes("bounda_person_rows"));
    expect(lookups).toHaveLength(6);
    for (const [, plan] of lookups) expect(scans(plan)).toEqual([]);
  });

  it("removes a row's references by index when the row goes", async () => {
    const { adapter, db } = nodeSqlite();
    await adapter.createStorage();
    const plan = db
      .prepare(
        `EXPLAIN QUERY PLAN DELETE FROM "bounda_person_rows" WHERE "store" = 'dead_letters' AND "row" = '["d"]'`,
      )
      .all()
      .map((row) => String(row.detail));
    expect(plan).toEqual([expect.stringContaining("bounda_person_rows_row_idx")]);
  });

  it("finds and purges the resolved dead letters by index", async () => {
    const { adapter, db } = nodeSqlite();
    const storage = await adapter.createStorage();
    const plans = await plansOf(db, async () => {
      await storage.deadLetterStore.firstResolvedAt();
      await storage.deadLetterStore.purge({ resolvedBy: new Date(), limit: 1 });
    });
    // Beside the fence the purge reads first, in its own transaction.
    expect(plans.filter(([sql]) => sql.includes("tenant_fence"))).toHaveLength(1);
    expect(plans.filter(([sql]) => !sql.includes("tenant_fence"))).toHaveLength(2);
    for (const [, plan] of plans.filter(([sql]) => !sql.includes("tenant_fence"))) {
      expect(plan).toContainEqual(expect.stringContaining("bounda_dead_letters_resolved_idx"));
      expect(scans(plan)).toEqual([]);
    }
  });
});

describe("the SQLite event store", () => {
  it("reads nothing of what the reader of the global stream passes by, nor past where it stops", async () => {
    const { eventStore } = await nodeSqlite().adapter.createStorage();
    for (const [index, type] of ["Placed", "Paid", "Paid", "Placed", "Placed"].entries()) {
      const aggregateId = `${index}`;
      await eventStore.append({
        aggregateType: "order",
        aggregateId,
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId, version: 1, type })],
      });
    }
    const skip = { kinds: [{ aggregateType: "order", type: "Paid" }], through: 4 };
    const read = async (limit: number) =>
      (await eventStore.readAll({ afterPosition: 0, limit, skip })).map(({ position }) => position);
    expect(await read(10)).toEqual([1, 4]);
    expect(await read(1)).toEqual([1]);
  });

  it("never reports a version past the events a load from a later version returns", async () => {
    const { adapter, db } = nodeSqlite();
    const storage = await adapter.createStorage();
    const stream = { aggregateType: "order", aggregateId: "1" };
    await storage.eventStore.append({
      ...stream,
      expectedVersion: 0,
      events: [1, 2].map((version) => pendingEvent({ aggregateId: "1", version })),
    });
    // An append lands between the first and the second statement of the load.
    let statements = 0;
    const racing: SqlDatabase = {
      run: async (sql, params) => {
        db.prepare(sql).run(...bind(params));
      },
      all: async (sql, params) => {
        statements += 1;
        if (statements === 2) {
          await storage.eventStore.append({
            ...stream,
            expectedVersion: 2,
            events: [pendingEvent({ aggregateId: "1", version: 3 })],
          });
        }
        return db.prepare(sql).all(...bind(params)) as Record<string, unknown>[];
      },
      write: () => Promise.reject(new Error("not written here")),
    };
    const store = createSqliteEventStore({ db: racing, ...eventTables });
    const loaded = await store.load({ ...stream, fromVersion: 2 });
    expect(loaded.events.map((event) => event.version)).toEqual([2]);
    expect(loaded.version).toBe(2);
    expect(statements).toBe(2);
  });

  it("reads a load from the first event, or from past the head, in one statement", async () => {
    const { adapter, db } = nodeSqlite();
    const storage = await adapter.createStorage();
    const stream = { aggregateType: "order", aggregateId: "1" };
    await storage.eventStore.append({
      ...stream,
      expectedVersion: 0,
      events: [1, 2].map((version) => pendingEvent({ aggregateId: "1", version })),
    });
    let statements = 0;
    const counting: SqlDatabase = {
      run: async () => {},
      all: async (sql, params) => {
        statements += 1;
        return db.prepare(sql).all(...bind(params)) as Record<string, unknown>[];
      },
      write: () => Promise.reject(new Error("not written here")),
    };
    const store = createSqliteEventStore({ db: counting, ...eventTables });
    expect(await store.load(stream)).toMatchObject({ version: 2 });
    expect(statements).toBe(1);
    expect(await store.load({ ...stream, fromVersion: 1 })).toMatchObject({ version: 2 });
    expect(statements).toBe(2);
    expect(await store.load({ ...stream, fromVersion: 3 })).toEqual({ events: [], version: 2 });
    expect(statements).toBe(3);
  });
});

describe("createSqliteAdapter", () => {
  it("is an adapter with the name and options it was given", () => {
    const { adapter } = nodeSqlite(undefined, "x_");
    expect(adapter).toMatchObject({
      kind: "bounda-adapter",
      name: "node-sqlite",
      options: { tablePrefix: "x_" },
    });
  });

  it("acquires the connection once per storage, read model and rebuild, and releases each", async () => {
    const { adapter, uses } = nodeSqlite();
    const opened = await adapter.createStorage();
    const readModel = await adapter.createReadModel({
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
    });
    const rebuild = await adapter.rebuildReadModel({
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
      progress: "rebuild:orderSummary:1",
    });
    expect(uses()).toBe(3);
    await rebuild.abort();
    await readModel.close();
    await opened.close();
    expect(uses()).toBe(0);
  });

  it("releases the connection of a storage, read model or rebuild that fails to open", async () => {
    const { adapter, db, uses } = nodeSqlite();
    const orders = { id: f.string().primaryKey(), total: f.number() };
    await (
      await adapter.createReadModel({ name: "orders", fields: orders, logger: silentLogger })
    ).close();
    const narrower = { id: f.string().primaryKey() };
    await expect(
      adapter.createReadModel({ name: "orders", fields: narrower, logger: silentLogger }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(
      adapter.rebuildReadModel({
        name: "orders",
        fields: { id: f.string().primaryKey(), "not an identifier": f.string() },
        logger: silentLogger,
        progress: "rebuild:orders:1",
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    db.close();
    await expect(adapter.createStorage()).rejects.toThrow(/not open/);
    expect(uses()).toBe(0);
  });

  it("releases a rebuild's connection when it commits or pauses too", async () => {
    const { adapter, uses } = nodeSqlite();
    const rebuild = (progress: string) =>
      adapter.rebuildReadModel({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
        progress,
      });
    const committed = await rebuild("rebuild:orderSummary:1");
    await committed.commit({ subscriber: "projection:orderSummary", position: 0 });
    const paused = await rebuild("rebuild:orderSummary:2");
    await paused.pause();
    expect(uses()).toBe(0);
  });

  it("releases a rebuild's connection when its commit fails, and once only when an abort follows", async () => {
    const { adapter, uses } = nodeSqlite();
    const args = {
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
      progress: "rebuild:orderSummary:1",
    };
    const older = await adapter.rebuildReadModel(args);
    const newer = await adapter.rebuildReadModel(args);
    await expect(
      older.commit({ subscriber: "projection:orderSummary", position: 0 }),
    ).rejects.toThrow(RebuildSupersededError);
    expect(uses()).toBe(1);
    await older.abort();
    expect(uses()).toBe(1);
    await newer.abort();
    expect(uses()).toBe(0);
  });

  it("opens the storage and a read model of a database at the latest version with one read each", async () => {
    const db = new DatabaseSync(":memory:");
    const open = { name: "orderSummary", fields: contractFields, logger: silentLogger };
    await nodeSqlite(db).adapter.createStorage();
    await nodeSqlite(db).adapter.createReadModel(open);
    const statements: string[] = [];
    const { adapter } = nodeSqlite(db, "bounda_", statements);
    await adapter.createStorage();
    expect(statements).toEqual([
      'SELECT "scope", max("version") AS "version" FROM "bounda_migrations" GROUP BY "scope"',
    ]);
    statements.length = 0;
    await adapter.createReadModel(open);
    expect(statements.filter((sql) => sql.includes("bounda_migrations"))).toHaveLength(1);
    expect(statements.filter((sql) => /^(CREATE|ALTER|INSERT|UPDATE|DROP)/.test(sql))).toEqual([]);
  });

  it("hands queries the host's raw handle", async () => {
    const { adapter, db } = nodeSqlite();
    const readModel = await adapter.createReadModel({
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
    });
    expect(readModel.client.raw).toBe(db);
  });

  it("prefixes every table and keeps data across adapters on the same database", async () => {
    const db = new DatabaseSync(":memory:");
    const first = await nodeSqlite(db, "app_").adapter.createStorage();
    await first.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "1", version: 1 })],
    });
    const again = nodeSqlite(db, "app_").adapter;
    expect(await (await again.createStorage()).eventStore.lastPosition()).toBe(1);
    await again.createReadModel({
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
    });
    expect(tableNames(db, "app_")).toEqual([
      "app_accepted_declaration",
      "app_checkpoints",
      "app_dead_letters",
      "app_disclosures",
      "app_event_marks",
      "app_event_types",
      "app_events",
      "app_forgotten_recipients",
      "app_idempotency_keys",
      "app_inbox",
      "app_index_keys",
      "app_lineage_names",
      "app_migrations",
      "app_person_rows",
      "app_personal_categories",
      "app_personal_keys",
      "app_persons",
      "app_recipients",
      "app_restricted_persons",
      "app_restricted_positions",
      "app_restrictions",
      "app_rm_order_summary",
      "app_scheduled_commands",
      "app_snapshots",
      "app_subscriber_failures",
      "app_superseded_keys",
      "app_tenancy",
      "app_tenant_fence",
    ]);
  });

  it("logs the lifecycle of a rebuild and leaves only the live table behind", async () => {
    const { adapter, db } = nodeSqlite();
    const { logs, logger } = recordingLogger();
    const args = {
      name: "orderSummary",
      fields: contractFields,
      logger,
      progress: "rebuild:orderSummary:1",
    };
    await (await adapter.rebuildReadModel(args)).commit({
      subscriber: "projection:x",
      position: 0,
    });
    const paused = await adapter.rebuildReadModel(args);
    await paused.transact(({ checkpointStore }) => checkpointStore.set(args.progress, 1));
    await paused.pause();
    const older = await adapter.rebuildReadModel(args);
    const newer = await adapter.rebuildReadModel(args);
    await older.abort();
    await newer.abort();
    const table = "bounda_rm_order_summary";
    const shadow = `${table}__rebuild`;
    expect(logs).toEqual([
      ["read model rebuild started", { readModel: "orderSummary", table, shadow }],
      ["read model rebuild committed", { readModel: "orderSummary", table }],
      ["read model rebuild started", { readModel: "orderSummary", table, shadow }],
      ["read model rebuild paused", { readModel: "orderSummary", table }],
      ["read model rebuild resumed", { readModel: "orderSummary", table, shadow }],
      ["read model rebuild resumed", { readModel: "orderSummary", table, shadow }],
      ["read model rebuild superseded", { readModel: "orderSummary", table }],
      ["read model rebuild aborted", { readModel: "orderSummary", table }],
    ]);
    expect(tableNames(db, "bounda_rm_order")).toEqual([table]);
  });

  it("sends what opening, committing and aborting a rebuild write to the driver in one batch each, after what they read", async () => {
    const batches: string[][] = [];
    const { adapter } = nodeSqlite(undefined, "bounda_", [], { batches });
    const args = {
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
      progress: "rebuild:orderSummary:1",
    };
    const model = await adapter.createReadModel(args);
    const shadow = '"bounda_rm_order_summary__rebuild"';
    const retired = '"bounda_rm_order_summary__retired"';
    const live = '"bounda_rm_order_summary"';
    // With the progress of a rebuild by other code to forget.
    const opening = async () => {
      await model.checkpointStore.set("rebuild:orderSummary:2", 1);
      batches.length = 0;
      return adapter.rebuildReadModel(args).then((rebuild) => {
        expect(batches).toHaveLength(1);
        expect(batches[0]?.[0]).toMatch(/^INSERT INTO "bounda_checkpoints"/);
        expect(batches[0]?.slice(1, 3)).toEqual([
          `DROP TABLE IF EXISTS ${shadow}`,
          `DROP TABLE IF EXISTS ${retired}`,
        ]);
        expect(batches[0]?.slice(-2).map((sql) => sql.split(" ")[0])).toEqual(["DELETE", "INSERT"]);
        return rebuild;
      });
    };
    const committed = await opening();
    batches.length = 0;
    await committed.commit({ subscriber: "projection:x", position: 3, marks: { "mark:x": 2 } });
    expect(batches).toHaveLength(1);
    expect(batches[0]?.slice(0, 3)).toEqual([
      `ALTER TABLE ${live} RENAME TO ${retired}`,
      `ALTER TABLE ${shadow} RENAME TO ${live}`,
      `DROP TABLE IF EXISTS ${retired}`,
    ]);
    expect(batches[0]?.slice(-3).map((sql) => sql.split(" ")[0])).toEqual([
      "INSERT",
      "INSERT",
      "DELETE",
    ]);
    const aborted = await opening();
    batches.length = 0;
    await aborted.abort();
    expect(batches).toEqual([
      [
        `DROP TABLE IF EXISTS ${shadow}`,
        expect.stringMatching(/^DELETE FROM "bounda_checkpoints"/),
      ],
    ]);
    await model.close();
  });

  it("leaves the live table, the shadow and the checkpoints as they were when a commit fails part-way", async () => {
    const db = new DatabaseSync(":memory:");
    let refusing = false;
    const { adapter } = nodeSqlite(db, "bounda_", [], {
      batches: [],
      failing: (sql) =>
        refusing && sql === 'DROP TABLE IF EXISTS "bounda_rm_order_summary__retired"',
    });
    const args = {
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
      progress: "rebuild:orderSummary:1",
    };
    const model = await adapter.createReadModel<ContractRow>(args);
    const row: ContractRow = { orderId: "1", customerId: "c-1", status: "placed", total: 10 };
    await model.table.insert(row);
    const rebuild = await adapter.rebuildReadModel<ContractRow>(args);
    await rebuild.transact(async ({ table, checkpointStore }) => {
      await table.insert({ ...row, total: 99 });
      await checkpointStore.set(args.progress, 4);
    });
    refusing = true;
    await expect(rebuild.commit({ subscriber: "projection:x", position: 4 })).rejects.toThrow(
      /refused/,
    );
    expect(await model.table.findMany({})).toEqual([row]);
    expect(db.prepare('SELECT "total" FROM "bounda_rm_order_summary__rebuild"').all()).toEqual([
      { total: 99 },
    ]);
    expect(await model.checkpointStore.get("projection:x")).toBe(0);
    expect(await model.checkpointStore.get(args.progress)).toBe(4);
    await model.close();
  });

  it("evolves a read model table additively and refuses destructive changes", async () => {
    const db = new DatabaseSync(":memory:");
    const { logs, logger } = recordingLogger();
    const v1 = { id: f.string().primaryKey(), total: f.number() };
    const first = await nodeSqlite(db).adapter.createReadModel<{ id: string; total: number }>({
      name: "orders",
      fields: v1,
      logger,
    });
    await first.table.insert({ id: "o-1", total: 5 });
    expect(logs).toEqual([]);

    const v2 = { ...v1, note: f.string().optional(), paid: f.boolean().index() };
    const second = await nodeSqlite(db).adapter.createReadModel<{
      id: string;
      total: number;
      note?: string;
      paid: boolean;
    }>({ name: "orders", fields: v2, logger });
    expect(logs).toEqual([
      ["read model table evolved", { readModel: "orders", table: "bounda_rm_orders", added: 3 }],
    ]);
    await nodeSqlite(db).adapter.createReadModel({ name: "orders", fields: v2, logger });
    expect(logs).toHaveLength(1);
    expect(await second.table.findOne({ id: "o-1" })).toEqual({ id: "o-1", total: 5 });
    await second.table.upsert({ id: "o-1", total: 5, paid: true, note: "hi" });
    expect(await second.table.findOne({ id: "o-1" })).toEqual({
      id: "o-1",
      total: 5,
      paid: true,
      note: "hi",
    });

    await expect(
      nodeSqlite(db).adapter.createReadModel({
        name: "orders",
        fields: { id: f.string().primaryKey() },
        logger: silentLogger,
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(
      nodeSqlite(db).adapter.createReadModel({
        name: "orders",
        fields: { ...v2, total: f.string() },
        logger: silentLogger,
      }),
    ).rejects.toThrow(/Changing a field's type needs a rebuild: run `bounda rebuild orders`/);
  });

  it("refuses a moved primary key, and indexes a field newly unique once", async () => {
    const db = new DatabaseSync(":memory:");
    const { logs, logger } = recordingLogger();
    const open = (fields: FieldsRecord) =>
      nodeSqlite(db).adapter.createReadModel<{ id: string; email: string }>({
        name: "people",
        fields,
        logger,
      });
    const first = await open({ id: f.string().primaryKey(), email: f.string() });
    await first.table.insert({ id: "1", email: "a@example.com" });
    await expect(open({ id: f.string(), email: f.string().primaryKey() })).rejects.toThrow(
      /Moving the primary key needs a rebuild/,
    );
    const unique = { id: f.string().primaryKey(), email: f.string().unique() };
    const second = await open(unique);
    await expect(second.table.insert({ id: "2", email: "a@example.com" })).rejects.toThrow();
    await open(unique);
    expect(logs).toEqual([
      ["read model table evolved", { readModel: "people", table: "bounda_rm_people", added: 1 }],
    ]);
    await expect(open({ id: f.string().primaryKey(), email: f.string() })).rejects.toThrow(
      /Dropping `unique\(\)` needs a rebuild/,
    );
  });

  it("does not take a column of a unique index over several columns for a unique column", async () => {
    const db = new DatabaseSync(":memory:");
    const fields = { id: f.string().primaryKey(), city: f.string(), street: f.string() };
    const open = () =>
      nodeSqlite(db).adapter.createReadModel({ name: "places", fields, logger: silentLogger });
    await open();
    db.exec('CREATE UNIQUE INDEX "places_address" ON "bounda_rm_places" ("city", "street")');
    await expect(open()).resolves.toBeDefined();
  });

  it("reports the stream version when loading past its end", async () => {
    const { eventStore } = await storage();
    await eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [1, 2, 3].map((version) => pendingEvent({ aggregateId: "1", version })),
    });
    expect(
      await eventStore.load({ aggregateType: "order", aggregateId: "1", fromVersion: 5 }),
    ).toEqual({ events: [], version: 3 });
    expect(
      await eventStore.load({ aggregateType: "order", aggregateId: "1", fromVersion: 2 }),
    ).toMatchObject({ version: 3 });
  });

  it("leaves lastError out of a claim that never failed", async () => {
    const { inboxLedger } = await storage();
    const key = { handler: "order.p", eventId: "e-1" };
    await inboxLedger.tryClaim({ ...key, now: new Date(), leaseMs: 1_000 });
    expect(await inboxLedger.get(key)).not.toHaveProperty("lastError");
    await inboxLedger.fail({ ...key, error: "boom" });
    expect(await inboxLedger.get(key)).toMatchObject({ lastError: "boom" });
  });
});

describe("the SQLite forget ledger", () => {
  it("lives in its own prefixed table, created the first time it is used", async () => {
    const { adapter, db } = nodeSqlite(undefined, "app_");
    const ledger = await adapter.createForgetLedger({ tenant: "t-1" });
    expect(tableNames(db, "app_")).toEqual([]);
    await ledger.read({ limit: 1 });
    expect(tableNames(db, "app_")).toEqual([
      "app_forget_ledger",
      "app_forget_ledger_fence",
      "app_forget_ledger_landing",
      "app_forget_ledger_marks",
      "app_migrations",
    ]);
  });
});

describe("dropping a read model on SQLite", () => {
  it("empties the table a view of the app's own reads, so every other read model still rebuilds", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const fields = contractFields;
    const open = (name: string) =>
      adapter.createReadModel<ContractRow>({ name, fields, logger: silentLogger });
    const directory = await open("directory");
    await directory.table.insert({ orderId: "1", customerId: "ana", status: "open", total: 1 });
    await open("people");
    db.exec('CREATE VIEW report AS SELECT * FROM "bounda_rm_directory"');
    const drop = () =>
      adapter.dropReadModel({
        name: "directory",
        subscriber: "projection:directory",
        decide: async () => true,
      });
    expect(db.prepare("SELECT * FROM report").all()).toHaveLength(1);
    await drop();
    expect(db.prepare("SELECT * FROM report").all()).toEqual([]);
    const rebuild = await adapter.rebuildReadModel({
      name: "people",
      fields,
      logger: silentLogger,
      progress: "rebuild:people:0001",
    });
    await rebuild.commit({ subscriber: "projection:people", position: 1 });

    db.exec("DROP VIEW report");
    await drop();
    expect(() => db.prepare('SELECT * FROM "bounda_rm_directory"')).toThrow("no such table");
  });

  it("drops one whose name leaves no room for a rebuild's tables", async () => {
    const { adapter } = createNodeSqliteAdapter();
    const name = `directory${"OfEveryone".repeat(3)}Here`;
    await adapter.createReadModel({ name, fields: contractFields, logger: silentLogger });
    const readModels = async () =>
      (await adapter.inspect()).filter(({ store }) => store === "readModel");
    expect(await readModels()).toHaveLength(1);
    await adapter.dropReadModel({
      name,
      subscriber: `projection:${name}`,
      decide: async () => true,
    });
    expect(await readModels()).toEqual([]);
  });

  it("leaves a table a foreign key of the app's own references, and every row that names it", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const directory = await adapter.createReadModel<ContractRow>({
      name: "directory",
      fields: contractFields,
      logger: silentLogger,
    });
    await directory.table.insert({ orderId: "1", customerId: "ana", status: "open", total: 1 });
    db.exec("PRAGMA foreign_keys = ON");
    db.exec(
      "CREATE TABLE notes (id TEXT REFERENCES bounda_rm_directory (order_id) ON DELETE CASCADE)",
    );
    db.exec("INSERT INTO notes VALUES ('1')");
    const dropped = adapter.dropReadModel({
      name: "directory",
      subscriber: "projection:directory",
      decide: async (store) => {
        await store.set("projection:directory", 9);
        return true;
      },
    });
    await expect(dropped).rejects.toThrow("a foreign key of another table references it");
    expect(db.prepare("SELECT * FROM notes").all()).toHaveLength(1);
    expect(await directory.table.count()).toBe(1);
    expect(await directory.checkpointStore.get("projection:directory")).toBe(0);
  });
});

describe("the SQLite fence", () => {
  it("lets a query's raw SQL read through a frozen read model, whatever it starts with, in no transaction", async () => {
    const statements: string[] = [];
    const { adapter } = nodeSqlite(undefined, "bounda_", statements);
    const readModel = await adapter.createReadModel<ContractRow>({
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
    });
    await readModel.fence.set({
      state: "frozen",
      tenant: "acme",
      since: "2026-03-01T00:00:00.000Z",
    });
    statements.length = 0;
    expect(await readModel.client.all('WITH "x" AS (SELECT 1 AS "n") SELECT "n" FROM "x"')).toEqual(
      [{ n: 1 }],
    );
    expect(statements).toEqual(['WITH "x" AS (SELECT 1 AS "n") SELECT "n" FROM "x"']);
  });
});
