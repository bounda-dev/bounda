import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import {
  type CommandPayloadArgs,
  ConfigurationError,
  createApp,
  DEFAULT_PERSONAL_CATEGORY,
  DEFAULT_TENANT,
  type EventPayloadArgs,
  type FieldsArgs,
  fieldBuilder as f,
  type PayloadArgs,
  type PersonalDataForgottenEvent,
  type Registry,
  readYourWrites,
  silentLogger,
  type Table,
  ValidationError,
} from "@bounda-dev/core";
import type { SchemaScopeName, Storage } from "@bounda-dev/core/adapter";
import { type SqlExecutor, tableNameFor } from "@bounda-dev/core/adapter/sql";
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
} from "@bounda-dev/core/adapter/testing";
import {
  createTestApp,
  createTestKeys,
  expectForgotten,
  NotForgottenError,
} from "@bounda-dev/core/testing";
import postgres, { type Sql } from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";
import { createPostgresqlDatabase } from "./database.ts";
import { createPostgresqlEventStore } from "./event-store.ts";
import { type PostgresqlAdapter, type PostgresqlOptions, postgresql } from "./index.ts";
import {
  migratePostgresql,
  postgresqlCheckpointsScope,
  postgresqlSchemaScopesFor,
  postgresqlStorageScope,
  replayPostgresql,
} from "./migrations.ts";
import { resolvePostgresqlOptions } from "./options.ts";
import { storageTablesFor } from "./schema.ts";
import { startTestDatabase } from "./test-support.ts";

const testDatabase = await startTestDatabase();
const url = testDatabase?.url ?? "";
const run = Date.now().toString(36);
const closers: (() => Promise<void>)[] = [];
let prefixes = 0;

// A client whose connections go through a proxy that counts what they send the server, each write
// a round trip at most.
const counted = async () => {
  const target = new URL(url);
  let sent = 0;
  const sockets = new Set<Socket>();
  const counter = createServer((client) => {
    const server = connect(Number(target.port), target.hostname);
    sockets.add(client).add(server);
    client.on("data", (chunk) => {
      sent += 1;
      server.write(chunk);
    });
    server.on("data", (chunk) => client.write(chunk));
    client.on("close", () => server.end());
    server.on("close", () => client.end());
    client.on("error", () => undefined);
    server.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => counter.listen(0, "127.0.0.1", resolve));
  // Destroys what is still connected, so a case that fails mid-query cannot keep the proxy open.
  closers.push(
    () =>
      new Promise((resolve) => {
        counter.close(() => resolve());
        for (const socket of sockets) socket.destroy();
      }),
  );
  const proxied = new URL(url);
  proxied.hostname = "127.0.0.1";
  proxied.port = String((counter.address() as AddressInfo).port);
  const client = postgres(proxied.toString(), { max: 1, onnotice: () => undefined });
  closers.push(() => client.end({ timeout: 5 }));
  await client`SELECT 1`;
  return {
    client,
    url: proxied.toString(),
    sentOf: async (work: () => Promise<unknown>): Promise<number> => {
      const before = sent;
      await work();
      return sent - before;
    },
  };
};

const fresh = (
  options: Partial<Extract<PostgresqlOptions, { readonly safeguard?: never }>> = {},
): PostgresqlAdapter => {
  prefixes += 1;
  return postgresql({
    url,
    tablePrefix: `t${run}_${prefixes}_`,
    maxConnections: 2,
    ...options,
  });
};

const closeOpened = async (): Promise<void> => {
  await Promise.all(closers.splice(0).map((close) => close()));
};

const openStorage = async (adapter?: PostgresqlAdapter): Promise<Storage> => {
  if (adapter === undefined) await closeOpened();
  const storage = await (adapter ?? fresh()).createStorage();
  closers.push(storage.close);
  return storage;
};

const openReadModel = async <Row extends object>(
  adapter: PostgresqlAdapter,
  name: string,
  fields: Parameters<PostgresqlAdapter["createReadModel"]>[0]["fields"],
  logger = silentLogger,
) => {
  const ports = await adapter.createReadModel<Row>({ name, fields, logger });
  closers.push(ports.close);
  return ports;
};

afterAll(async () => {
  await closeOpened();
  await testDatabase?.close();
});

describe.skipIf(testDatabase === null)("postgresql adapter", () => {
  latestSchemaContract({
    create: async () => {
      const adapter = fresh();
      const { tablePrefix: prefix, schema } = resolvePostgresqlOptions(adapter.options);
      const client = postgres(url, {
        max: 1,
        onnotice: () => undefined,
        connection: { search_path: schema },
      });
      closers.push(() => client.end({ timeout: 5 }));
      return {
        adapter,
        prefix,
        execute: async (statement) => [...(await client.unsafe(statement))],
        replay: () =>
          replayPostgresql({
            db: createPostgresqlDatabase(client),
            schema,
            prefix,
            scopes: Object.values(
              postgresqlSchemaScopesFor({ schema, tables: storageTablesFor({ prefix, schema }) }),
            ),
          }),
      };
    },
    dialect: "postgresql",
  });
  storageSchemaContract({
    create: async () => {
      const adapter = fresh();
      const { tablePrefix: prefix } = resolvePostgresqlOptions(adapter.options);
      const client = postgres(url, { max: 1, onnotice: () => undefined });
      closers.push(() => client.end({ timeout: 5 }));
      return {
        adapter,
        prefix,
        execute: async (statement) => [...(await client.unsafe(statement))],
      };
    },
    dialect: "postgresql",
  });
  eventStoreContract({ create: openStorage });
  personalDataExportContract({ create: async () => fresh() });
  tenantExportContract({ create: async () => fresh() });
  appReaderContract({ create: async () => fresh() });

  it("has the server refuse a write no check of Bounda's sees, opened only to be read", async () => {
    const sql = postgres(url, { max: 1 });
    try {
      const { all } = createPostgresqlDatabase(sql, { reads: true });
      await expect(
        all("WITH made AS (SELECT lo_create(0) AS id) SELECT id FROM made", []),
      ).rejects.toThrow(/read-only transaction/);
    } finally {
      await sql.end();
    }
  });
  deadLetterRetentionContract({ create: async () => fresh() });
  subscriberFailureRetentionContract({ create: async () => fresh() });
  accessLogContract({ create: async () => fresh() });
  withinTransactionContract({ create: async () => fresh() });
  checkpointStoreContract({ create: async () => (await openStorage()).checkpointStore });
  inboxLedgerContract({ create: async () => (await openStorage()).inboxLedger });
  deadLetterStoreContract({ create: openStorage });
  schedulerContract({ create: async () => (await openStorage()).scheduler });
  idempotencyStoreContract({ create: () => openStorage() });
  snapshotStoreContract({ create: () => openStorage() });
  storageTransactionContract({ create: () => openStorage() });
  personalKeyStoreContract({ create: async () => openStorage() });
  personStoreContract({ create: async () => (await openStorage()).persons });
  recipientStoreContract({ create: openStorage });
  tenancyContract({ create: openStorage });
  tenantFenceContract({
    create: async () => {
      await closeOpened();
      return fresh();
    },
  });
  tenantKeyStoreContract({
    create: async () => {
      const store = await fresh().createTenantKeyStore();
      closers.push(async () => store.close?.());
      return store;
    },
  });

  it("keeps every tenant's record in its own table, under the adapter's prefix", async () => {
    const adapter = fresh();
    const { tablePrefix } = resolvePostgresqlOptions(adapter.options);
    const store = await adapter.createTenantKeyStore();
    closers.push(async () => store.close?.());
    await store.put("acme", { store: "s-1", keys: [], forgotten: null }, null);
    const client = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => client.end({ timeout: 5 }));
    const rows = await client.unsafe(
      `SELECT "table_name" FROM information_schema.tables WHERE "table_name" LIKE '${tablePrefix}%' ORDER BY "table_name"`,
    );
    expect(rows.map((row) => row.table_name)).toEqual([
      `${tablePrefix}migrations`,
      `${tablePrefix}tenant_keys`,
    ]);
  });
  inspectionContract({
    create: async () => {
      await closeOpened();
      return fresh({ tablePrefix: "bounda_", schema: `inspected_${run}_${prefixes}` });
    },
  });
  subscriberFailureStoreContract({ create: openStorage });
  acceptedDeclarationStoreContract({ create: openStorage });
  forgetLedgerContract({
    create: async () => {
      await closeOpened();
      const adapter = fresh();
      return async (tenant) => {
        const ledger = await adapter.createForgetLedger({ tenant });
        closers.push(async () => ledger.close?.());
        return ledger;
      };
    },
  });

  it("takes the fence's lock and the append lock as a transaction starts, before anything it writes, and lets go of both with the transaction", async () => {
    const storage = await openStorage();
    const advisoryLocks = async (executor: { all: SqlExecutor["all"] }) =>
      Number(
        (
          await executor.all(
            // Of this database alone: the server may be one that other test files share.
            "SELECT count(*)::int AS \"n\" FROM pg_locks WHERE locktype = 'advisory' AND database = (SELECT oid FROM pg_database WHERE datname = current_database())",
            [],
          )
        )[0]?.n ?? 0,
      );
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    const outside = {
      all: (statement: string) =>
        sql.unsafe(statement) as unknown as Promise<Record<string, unknown>[]>,
    };
    try {
      expect(await advisoryLocks(outside)).toBe(0);
      await expect(
        storage.transact(async (tx) => {
          // The fence's lock, held shared, and the append lock.
          expect(await advisoryLocks(outside)).toBe(2);
          await tx.eventStore.append({
            aggregateType: "order",
            aggregateId: "1",
            expectedVersion: 0,
            events: [pendingEvent({ aggregateId: "1", version: 1 })],
          });
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await advisoryLocks(outside)).toBe(0);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
  tableContract({
    create: async () => {
      await closeOpened();
      return (
        await openReadModel<{
          readonly orderId: string;
          readonly customerId: string;
          readonly status: string;
          readonly total: number;
          readonly paidAt?: Date;
        }>(fresh(), "orderSummary", contractFields)
      ).table;
    },
  });
  viewContract({
    create: async () => {
      await closeOpened();
      return fresh();
    },
  });
  readModelRebuildContract({
    create: async () => {
      await closeOpened();
      return fresh();
    },
  });
  readModelTransactionContract({
    create: async () => {
      await closeOpened();
      return fresh();
    },
    locking: "per-subscriber",
  });
  restrictedReadsContract({
    create: async () => {
      await closeOpened();
      return fresh();
    },
  });
  copiedValuesContract({ create: async () => fresh() });
  keptProcessStateContract({ create: async () => fresh() });
  keptValuesContract({
    create: async () => {
      const storage = fresh();
      const prefix = `t${run}_${prefixes}_`;
      return { storage, table: (readModel) => tableNameFor({ prefix, readModel }) };
    },
  });
  restrictedSqlContract({
    create: async () => {
      const storage = fresh();
      const prefix = `t${run}_${prefixes}_`;
      return {
        storage,
        table: (readModel) => tableNameFor({ prefix, readModel }),
        raw: async (driver, sql) => (driver as Sql).unsafe(sql),
      };
    },
  });

  it("keeps the stores of two schemas apart: neither waits on the other's append or projection lock", async () => {
    const [first, second] = [`a_${run}`, `b_${run}`].map((schema) =>
      fresh({ schema, tablePrefix: "bounda_" }),
    );
    const one = await openStorage(first as PostgresqlAdapter);
    const other = await openStorage(second as PostgresqlAdapter);
    const append = (storage: Storage) =>
      storage.eventStore.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered: () => void = () => undefined;
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const transaction = one.transact(async (tx) => {
      entered();
      await held;
      await tx.eventStore.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
      });
    });
    await holding;
    await append(other);
    expect(await other.eventStore.lastPosition()).toBe(1);

    const readModels = await Promise.all(
      [first, second].map((adapter) =>
        openReadModel(adapter as PostgresqlAdapter, "orderSummary", contractFields),
      ),
    );
    const projecting = readModels[0]?.transact({
      subscriber: "projection:orderSummary",
      wait: true,
      work: async () => {
        await held;
      },
    });
    const elsewhere = await readModels[1]?.transact({
      subscriber: "projection:orderSummary",
      wait: false,
      work: async () => "done",
    });
    expect(elsewhere).toEqual({ acquired: true, value: "done" });
    release();
    await Promise.all([transaction, projecting]);
  });

  it("refuses a schema and prefix whose notification channel PostgreSQL cannot hold", () => {
    // `<schema>.bounda_events` is 63 bytes, PostgreSQL's limit, with a schema of 49.
    expect(() => postgresql({ url, schema: "s".repeat(49) })).not.toThrow();
    expect(() => postgresql({ url, schema: "s".repeat(50) })).toThrow(
      new ConfigurationError(
        `schema "${"s".repeat(50)}" and tablePrefix "bounda_" make the notification channel "${"s".repeat(50)}.bounda_events", longer than PostgreSQL's 63 bytes; shorten one of them`,
      ),
    );
  });

  it("indexes a field newly indexed, and reopens it without changing it", async () => {
    const adapter = fresh();
    const evolved: string[] = [];
    const logger = {
      ...silentLogger,
      info: (message: string) => {
        evolved.push(message);
      },
    };
    const plain = {
      id: f.string().primaryKey().notPersonal(),
      city: f.string().notPersonal(),
      code: f.string().unique().notPersonal(),
    };
    await openReadModel(adapter, "places", plain, logger);
    expect(evolved).toEqual([]);
    const indexed = { ...plain, city: f.string().index().notPersonal() };
    const first = await openReadModel(adapter, "places", indexed, logger);
    await openReadModel(adapter, "places", indexed, logger);
    expect(evolved).toEqual(["read model table evolved"]);
    const raw = first.client.raw as Sql;
    const indexes =
      await raw`SELECT indexname FROM pg_indexes WHERE indexname = ${`t${run}_${prefixes}_rm_places_city_idx`}`;
    expect(indexes).toHaveLength(1);
  });

  it("empties the table of a read model dropped while a view of the app's own reads it", async () => {
    const adapter = fresh();
    const fields = { id: f.string().primaryKey().notPersonal() };
    const model = await openReadModel(adapter, "places", fields);
    await model.table.insert({ id: "1" });
    await model.checkpointStore.set("projection:places", 4);
    const raw = model.client.raw as Sql;
    const table = `t${run}_${prefixes}_rm_places`;
    await raw.unsafe(`CREATE VIEW "${table}_report" AS SELECT * FROM "${table}"`);
    const drop = () =>
      adapter.dropReadModel({
        name: "places",
        subscriber: "projection:places",
        decide: async (store) => {
          await store.remove("projection:places");
          return true;
        },
      });
    expect(await drop()).toBe(true);
    expect(await raw.unsafe(`SELECT * FROM "${table}_report"`)).toHaveLength(0);
    expect(await model.table.count()).toBe(0);
    expect(await model.checkpointStore.get("projection:places")).toBe(0);
    await raw.unsafe(`DROP VIEW "${table}_report"`);
    expect(await drop()).toBe(true);
    await expect(raw.unsafe(`SELECT * FROM "${table}"`)).rejects.toThrow("does not exist");
  });

  it("leaves a table a foreign key of the app's own references, and every row that names it", async () => {
    const adapter = fresh();
    const fields = { id: f.string().primaryKey().notPersonal() };
    const model = await openReadModel(adapter, "places", fields);
    await model.table.insert({ id: "1" });
    const raw = model.client.raw as Sql;
    const table = `t${run}_${prefixes}_rm_places`;
    await raw.unsafe(
      `CREATE TABLE "${table}_notes" (id TEXT REFERENCES "${table}" (id) ON DELETE CASCADE)`,
    );
    await raw.unsafe(`INSERT INTO "${table}_notes" VALUES ('1')`);
    const dropped = adapter.dropReadModel({
      name: "places",
      subscriber: "projection:places",
      decide: async () => true,
    });
    await expect(dropped).rejects.toThrow("other objects depend on it");
    expect(await raw.unsafe(`SELECT * FROM "${table}_notes"`)).toHaveLength(1);
    expect(await model.table.count()).toBe(1);
    await raw.unsafe(`DROP TABLE "${table}_notes"`);
  });

  it("creates the checkpoints table of a read model's database from before the tables were versioned", async () => {
    const adapter = fresh();
    const fields = { id: f.string().primaryKey().notPersonal() };
    const first = await openReadModel(adapter, "places", fields);
    const raw = first.client.raw as Sql;
    await raw.unsafe(`DROP TABLE "t${run}_${prefixes}_checkpoints"`);
    await raw.unsafe(`DROP TABLE "t${run}_${prefixes}_migrations"`);
    const again = await openReadModel(adapter, "places", fields);
    expect(await again.checkpointStore.get("projection:places")).toBe(0);
  });

  it("makes a boot that changes the schema wait for the schema's lock", async () => {
    const schema = `wait_${run}`;
    const holder = postgres(url, { max: 1, onnotice: () => undefined });
    try {
      await holder`SELECT pg_advisory_lock(hashtext(${`bounda:${schema}:schema`}))`;
      let opened = false;
      const opening = openStorage(fresh({ schema })).then(() => {
        opened = true;
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(opened).toBe(false);
      await holder`SELECT pg_advisory_unlock(hashtext(${`bounda:${schema}:schema`}))`;
      await opening;
      expect(opened).toBe(true);
    } finally {
      await holder.end({ timeout: 5 });
    }
  });

  it("opens a storage and a read model of a schema at the latest version without taking its lock", async () => {
    const schema = `current_${run}`;
    const adapter = fresh({ schema });
    await openStorage(adapter);
    await openReadModel(adapter, "orderSummary", contractFields);
    const holder = postgres(url, { max: 1, onnotice: () => undefined });
    try {
      await holder`SELECT pg_advisory_lock(hashtext(${`bounda:${schema}:schema`}))`;
      expect(await (await openStorage(adapter)).eventStore.lastPosition()).toBe(0);
      await openReadModel(adapter, "orderSummary", contractFields);
      await holder`SELECT pg_advisory_unlock(hashtext(${`bounda:${schema}:schema`}))`;
    } finally {
      await holder.end({ timeout: 5 });
    }
  });

  it("migrates a schema with no versions table yet, and rethrows any other failure to read it", async () => {
    const client = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => client.end({ timeout: 5 }));
    const db = createPostgresqlDatabase(client);
    const failing = { ...db, all: () => Promise.reject(new Error("connection lost")) };
    await expect(
      migratePostgresql({ db: failing, schema: "public", prefix: `m${run}_`, scopes: [] }),
    ).rejects.toThrow("connection lost");
    const prefix = `m${run}_`;
    await migratePostgresql({
      db,
      schema: "public",
      prefix,
      scopes: [
        postgresqlCheckpointsScope({
          checkpoints: `"${prefix}checkpoints"`,
          restrictedPersons: `"${prefix}restricted_persons"`,
          restrictedPositions: `"${prefix}restricted_positions"`,
          tenantFence: `"${prefix}tenant_fence"`,
        }),
      ],
    });
    expect(
      await db.all(`SELECT "scope", "version" FROM "${prefix}migrations" ORDER BY "version"`, []),
    ).toEqual([
      { scope: "checkpoints", version: 1 },
      { scope: "checkpoints", version: 2 },
      { scope: "checkpoints", version: 3 },
      { scope: "checkpoints", version: 4 },
      { scope: "checkpoints", version: 5 },
      { scope: "checkpoints", version: 6 },
    ]);
  });

  it("creates a new schema's tables in a few round trips, however many migrations shaped them", async () => {
    const { client, sentOf } = await counted();
    const prefix = `rt${run}_`;
    const migrate = () =>
      sentOf(() =>
        migratePostgresql({
          db: createPostgresqlDatabase(client),
          schema: "public",
          prefix,
          scopes: Object.values(
            postgresqlSchemaScopesFor({
              schema: "public",
              tables: storageTablesFor({ prefix, schema: "public" }),
            }),
          ),
        }),
      );
    expect(await migrate()).toBeLessThanOrEqual(13);
    expect(await migrate()).toBe(1);
  });

  it("replays a schema an earlier version left behind in a few round trips per scope, however many migrations it applies", async () => {
    const { client, sentOf } = await counted();
    const prefix = `rp${run}_`;
    expect(
      await sentOf(() =>
        replayPostgresql({
          db: createPostgresqlDatabase(client),
          schema: "public",
          prefix,
          scopes: Object.values(
            postgresqlSchemaScopesFor({
              schema: "public",
              tables: storageTablesFor({ prefix, schema: "public" }),
            }),
          ),
        }),
      ),
    ).toBeLessThanOrEqual(86);
  });

  it("leaves nothing of a scope whose last migration fails part-way, and replays it whole next time", async () => {
    const client = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => client.end({ timeout: 5 }));
    const db = createPostgresqlDatabase(client);
    const prefix = `pw${run}_`;
    const scope = postgresqlStorageScope({
      schema: "public",
      tables: storageTablesFor({ prefix, schema: "public" }),
    });
    const last = scope.migrations.at(-1);
    if (last === undefined) throw new Error("no migration");
    const failing = {
      ...scope,
      migrations: [
        ...scope.migrations.slice(0, -1),
        {
          version: last.version,
          migrate: async (tx: Parameters<typeof last.migrate>[0]) => {
            await last.migrate(tx);
            throw new Error("boom");
          },
        },
      ],
    };
    await expect(
      replayPostgresql({ db, schema: "public", prefix, scopes: [failing] }),
    ).rejects.toThrow("boom");
    const tablesLeft = () =>
      db.all(
        `SELECT "tablename" FROM pg_tables WHERE "schemaname" = 'public' AND starts_with("tablename", $1)`,
        [prefix],
      );
    expect(await tablesLeft()).toEqual([]);
    await replayPostgresql({ db, schema: "public", prefix, scopes: [scope] });
    expect(
      await db.all(`SELECT max("version") AS "version" FROM "${prefix}migrations"`, []),
    ).toEqual([{ version: scope.migrations.length }]);
  });

  it("opens, commits and aborts a rebuild in a few round trips each, however many statements it writes", async () => {
    const { url: through, sentOf } = await counted();
    const adapter = fresh({ url: through });
    const args = {
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
      progress: "rebuild:orderSummary:1",
    };
    // Open throughout, so every rebuild shares its connection.
    const live = await adapter.createReadModel(args);
    let rebuild = await adapter.rebuildReadModel(args);
    await rebuild.pause();
    const opening = await sentOf(async () => {
      rebuild = await adapter.rebuildReadModel(args);
    });
    const committing = await sentOf(() =>
      rebuild.commit({ subscriber: "projection:orderSummary", position: 1, marks: { m: 1 } }),
    );
    rebuild = await adapter.rebuildReadModel(args);
    const aborting = await sentOf(() => rebuild.abort());
    await live.close();
    expect(opening).toBeLessThanOrEqual(18);
    expect(committing).toBeLessThanOrEqual(21);
    expect(aborting).toBeLessThanOrEqual(13);
  });

  it("runs a batch in order, a statement with parameters on its own and each run of those without as one", async () => {
    const client = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => client.end({ timeout: 5 }));
    const db = createPostgresqlDatabase(client);
    const name = `"batch${run}"`;
    await db.write(async ({ batch }) => {
      expect(batch).toBeDefined();
      await batch?.([
        { sql: `CREATE TABLE ${name} ("n" INTEGER)`, params: [] },
        { sql: `INSERT INTO ${name} VALUES ($1)`, params: [1] },
        { sql: `INSERT INTO ${name} VALUES (2)`, params: [] },
        { sql: `INSERT INTO ${name} VALUES (3)`, params: [] },
        { sql: `INSERT INTO ${name} VALUES ($1)`, params: [4] },
      ]);
    });
    expect(await db.all(`SELECT "n" FROM ${name} ORDER BY "n"`, [])).toEqual([
      { n: 1 },
      { n: 2 },
      { n: 3 },
      { n: 4 },
    ]);
  });

  it("names as each scope's latest tables every table its migrations leave, and no other", async () => {
    const client = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => client.end({ timeout: 5 }));
    const db = createPostgresqlDatabase(client);
    const names = Object.keys(
      postgresqlSchemaScopesFor({
        schema: "public",
        tables: storageTablesFor({ prefix: `l${run}_`, schema: "public" }),
      }),
    ) as SchemaScopeName[];
    for (const [index, name] of names.entries()) {
      const prefix = `l${run}_${index}_`;
      const scope = postgresqlSchemaScopesFor({
        schema: "public",
        tables: storageTablesFor({ prefix, schema: "public" }),
      })[name];
      await replayPostgresql({ db, schema: "public", prefix, scopes: [scope] });
      const left = await db.all(
        `SELECT "tablename" FROM pg_tables WHERE "schemaname" = 'public' AND starts_with("tablename", $1) AND "tablename" <> $2`,
        [prefix, `${prefix}migrations`],
      );
      expect([...scope.latest.tables].sort()).toEqual(
        left.map(({ tablename }) => `"${String(tablename)}"`).sort(),
      );
    }
  });

  it("takes in the keys of a schema from before categories, in the default category, last active when their person was", async () => {
    const adapter = fresh();
    const { tablePrefix: prefix, schema } = resolvePostgresqlOptions(adapter.options);
    const client = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => client.end({ timeout: 5 }));
    const db = createPostgresqlDatabase(client);
    const tables = storageTablesFor({ prefix, schema });
    const current = postgresqlStorageScope({ schema, tables });
    await replayPostgresql({
      db,
      schema,
      prefix,
      scopes: [{ ...current, migrations: current.migrations.slice(0, 1) }],
    });
    const at = "2026-01-01T00:00:00.000Z";
    await db.run(
      `INSERT INTO "${schema}".${tables.persons} ("person", "last_active_at", "forgotten_at") VALUES ('p-1', $1, NULL), ('p-2', $1, $1)`,
      [at],
    );
    await db.run(
      `INSERT INTO "${schema}".${tables.personalKeys} ("person", "key", "fingerprint") VALUES ('p-1', 'k-1', 'f-1'), ('p-2', 'k-2', 'f-2'), ('p-3', 'k-3', 'f-3')`,
      [],
    );
    const storage = await openStorage(adapter);
    expect(await storage.personalKeys.find("p-1", "f-1")).toEqual({
      category: DEFAULT_PERSONAL_CATEGORY,
      key: { key: "k-1", fingerprint: "f-1", kid: null },
      retainedSince: null,
      lastActiveAt: at,
    });
    expect((await storage.personalKeys.find("p-2", "f-2"))?.lastActiveAt).toBeNull();
    expect((await storage.personalKeys.find("p-3", "f-3"))?.lastActiveAt).toBeNull();
    expect(
      await storage.personalKeys.add("p-1", "invoices", {
        key: "k-4",
        fingerprint: "f-4",
        kid: null,
      }),
    ).toEqual({ key: "k-4", fingerprint: "f-4", kid: null });
  });

  it("creates the forget ledger's table in its schema once, and takes no lock once it is there", async () => {
    const schema = `ledger_${run}`;
    const adapter = fresh({ schema });
    const first = await adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
    closers.push(async () => first.close?.());
    await first.read({ limit: 1 });
    const holder = postgres(url, { max: 1, onnotice: () => undefined });
    try {
      const tables = await holder`SELECT tablename FROM pg_tables WHERE schemaname = ${schema}`;
      expect(tables.map(({ tablename }) => tablename).sort()).toEqual([
        `t${run}_${prefixes}_forget_ledger`,
        `t${run}_${prefixes}_forget_ledger_fence`,
        `t${run}_${prefixes}_forget_ledger_landing`,
        `t${run}_${prefixes}_forget_ledger_marks`,
        `t${run}_${prefixes}_migrations`,
      ]);
      await holder`SELECT pg_advisory_lock(hashtext(${`bounda:${schema}:schema`}))`;
      const second = await adapter.createForgetLedger({ tenant: DEFAULT_TENANT });
      closers.push(async () => second.close?.());
      expect(await second.read({ limit: 1 })).toEqual([]);
      await holder`SELECT pg_advisory_unlock(hashtext(${`bounda:${schema}:schema`}))`;
    } finally {
      await holder.end({ timeout: 5 });
    }
  });

  it("notifies listeners of every committed append with the last position", async () => {
    const storage = await openStorage();
    const notifier = storage.notifier as NonNullable<typeof storage.notifier>;
    const heard: (number | undefined)[] = [];
    const stop = await notifier.subscribe((position) => {
      heard.push(position);
    });
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "n-1",
      expectedVersion: 0,
      events: [1, 2].map((version) => pendingEvent({ aggregateId: "n-1", version })),
    });
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "n-1",
      expectedVersion: 2,
      events: [],
    });
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "n-2",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "n-2", version: 1 })],
    });
    await vi.waitFor(() => expect(heard).toEqual([2, 3]), { timeout: 5_000 });

    const witnessed: (number | undefined)[] = [];
    const stopWitness = await notifier.subscribe((position) => {
      witnessed.push(position);
    });
    await stop();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "n-3",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "n-3", version: 1 })],
    });
    await vi.waitFor(() => expect(witnessed).toEqual([4]), { timeout: 5_000 });
    expect(heard).toEqual([2, 3]);
    await stopWitness();
  });

  it("reports the stream version even when loading past its end", async () => {
    const { eventStore } = await openStorage();
    await eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [1, 2, 3].map((version) => pendingEvent({ aggregateId: "1", version })),
    });
    expect(
      await eventStore.load({ aggregateType: "order", aggregateId: "1", fromVersion: 5 }),
    ).toEqual({ events: [], version: 3 });
  });

  it("leaves lastError out of a claim that never failed", async () => {
    const { inboxLedger } = await openStorage();
    const key = { handler: "order.p", eventId: "e-1" };
    await inboxLedger.tryClaim({ ...key, now: new Date(), leaseMs: 1_000 });
    expect(await inboxLedger.get(key)).not.toHaveProperty("lastError");
    await inboxLedger.fail({ ...key, error: "boom" });
    expect(await inboxLedger.get(key)).toMatchObject({ lastError: "boom" });
  });

  it("hands out gap-free positions in commit order to a reader racing 20 writers", async () => {
    const { eventStore } = await openStorage(fresh({ maxConnections: 10 }));
    const writers = Array.from({ length: 20 }, (_, index) =>
      (async () => {
        for (let version = 1; version <= 5; version += 1) {
          await eventStore.append({
            aggregateType: "order",
            aggregateId: `w-${index}`,
            expectedVersion: version - 1,
            events: [pendingEvent({ aggregateId: `w-${index}`, version })],
          });
        }
      })(),
    );
    const seen: number[] = [];
    const reader = (async () => {
      let last = 0;
      while (seen.length < 100) {
        const batch = await eventStore.readAll({ afterPosition: last, limit: 7 });
        for (const event of batch) {
          expect(event.position).toBe(last + 1);
          last = event.position;
          seen.push(last);
        }
        if (batch.length === 0) await new Promise((resolve) => setTimeout(resolve, 2));
      }
    })();
    await Promise.all([...writers, reader]);
    expect(seen).toEqual(Array.from({ length: 100 }, (_, index) => index + 1));
    expect(await eventStore.lastPosition()).toBe(100);
  });

  it("holds off a writer of the rows an append checked, that takes no append lock, until the append commits", async () => {
    const storage = await openStorage();
    await storage.personalKeys.add("c-1", DEFAULT_PERSONAL_CATEGORY, {
      key: "k",
      fingerprint: "f",
      kid: null,
    });
    await storage.persons.restrict("c-2", {
      ground: "accuracy-contested",
      categories: null,
      since: new Date(),
      by: "r-1",
    });
    await storage.persons.unrestrict("c-2", await storage.persons.restrictions("c-2"));
    const steps: string[] = [];
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let checked = (): void => {};
    const checking = new Promise<void>((resolve) => {
      checked = resolve;
    });
    const append = storage.transact(async (tx) => {
      await tx.eventStore.append({
        aggregateType: "order",
        aggregateId: "1",
        expectedVersion: 0,
        events: [pendingEvent({ aggregateId: "1", version: 1 })],
        persons: [{ person: "c-1", fingerprint: "f" }],
        touches: ["c-2"],
      });
      checked();
      await held;
      steps.push("append committed");
    });
    await checking;
    const writes = [
      storage.personalKeys.remove("c-1", "f").then(() => steps.push("key removed")),
      storage.persons
        .restrict("c-2", {
          ground: "accuracy-contested",
          categories: null,
          since: new Date(),
          by: "r-2",
        })
        .then(() => steps.push("restricted")),
    ];
    // A writer waits on a row lock the append holds (the pool may queue the other), and nothing
    // finished meanwhile.
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => sql.end({ timeout: 5 }));
    await vi.waitFor(async () => {
      const [row] =
        await sql`SELECT count(*)::int AS "waiting" FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "datname" = current_database()`;
      expect(row?.waiting).toBeGreaterThan(0);
    });
    expect(steps).toEqual([]);
    release();
    await Promise.all([append, ...writes]);
    expect(steps[0]).toBe("append committed");
    expect(steps).toHaveLength(3);
  });

  it("records a transaction's new kinds once its work is done, so a reseal that takes no append lock never deadlocks with it", async () => {
    const storage = await openStorage();
    const atVersion2 = (aggregateId: string, type: string) => {
      const event = pendingEvent({ aggregateId, version: 1, type });
      return { ...event, metadata: { ...event.metadata, schemaVersion: 2 } };
    };
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [
        pendingEvent({ aggregateId: "1", version: 1, type: "A" }),
        pendingEvent({ aggregateId: "1", version: 2, type: "B" }),
      ],
    });
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wrote = (): void => {};
    const writing = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    const transaction = storage.transact(async (tx) => {
      await tx.eventStore.append({
        aggregateType: "order",
        aggregateId: "2",
        expectedVersion: 0,
        events: [atVersion2("2", "B")],
      });
      wrote();
      await held;
      await tx.eventStore.append({
        aggregateType: "order",
        aggregateId: "3",
        expectedVersion: 0,
        events: [atVersion2("3", "A")],
      });
    });
    await writing;
    let resealed = false;
    const reseal = storage.eventStore
      .reseal([
        { position: 1, payload: {}, person: null, schemaVersion: 2 },
        { position: 2, payload: {}, person: null, schemaVersion: 2 },
      ])
      .finally(() => {
        resealed = true;
      });
    // Written as it appends, the transaction's kind would hold the reseal on a row lock until it
    // took the reseal's other kind itself.
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => sql.end({ timeout: 5 }));
    await vi.waitFor(async () => {
      if (resealed) return;
      const [row] =
        await sql`SELECT count(*)::int AS "waiting" FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "datname" = current_database()`;
      expect(row?.waiting).toBeGreaterThan(0);
    });
    release();
    await Promise.all([transaction, reseal]);
    expect(
      (await storage.eventStore.types())
        .map(({ type, schemaVersion }) => `${type}@${schemaVersion}`)
        .sort(),
    ).toEqual(["A@1", "A@2", "B@1", "B@2"]);
  });

  it("leaves an event a transaction wrote again from what both read, once the reseal waiting on its row sees it commit", async () => {
    const storage = await openStorage();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "1", version: 1 })],
    });
    const [read] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    const from = { payload: read?.payload, schemaVersion: 1 };
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wrote = (): void => {};
    const writing = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    const first = storage.transact(async (tx) => {
      const left = await tx.eventStore.reseal([
        { position: 1, payload: { by: "first" }, person: null, from },
      ]);
      wrote();
      await held;
      return left;
    });
    await writing;
    const second = storage.eventStore.reseal([
      { position: 1, payload: { by: "second" }, person: null, from },
    ]);
    // Checked before the row was locked, the reseal would write over the transaction once it commits.
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => sql.end({ timeout: 5 }));
    await vi.waitFor(async () => {
      const [row] =
        await sql`SELECT count(*)::int AS "waiting" FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "datname" = current_database()`;
      expect(row?.waiting).toBeGreaterThan(0);
    });
    release();
    expect(await first).toEqual([]);
    expect(await second).toEqual([1]);
    const [written] = await storage.eventStore.readAll({ afterPosition: 0, limit: 1 });
    expect(written?.payload).toEqual({ by: "first" });
  });

  it("locks the events a reseal checks in position order, so it never deadlocks with a transaction that reseals them in turn", async () => {
    const storage = await openStorage();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [
        pendingEvent({ aggregateId: "1", version: 1 }),
        pendingEvent({ aggregateId: "1", version: 2 }),
      ],
    });
    const read = await storage.eventStore.readAll({ afterPosition: 0, limit: 2 });
    const again = (position: number, by: string) => ({
      position,
      payload: { by },
      person: null,
      from: { payload: read[position - 1]?.payload, schemaVersion: 1 },
    });
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wrote = (): void => {};
    const writing = new Promise<void>((resolve) => {
      wrote = resolve;
    });
    const transaction = storage.transact(async (tx) => {
      const first = await tx.eventStore.reseal([again(1, "transaction")]);
      wrote();
      await held;
      return [...first, ...(await tx.eventStore.reseal([again(2, "transaction")]))];
    });
    await writing;
    // Given the second event first, it would hold it while it waits for the first.
    const reseal = storage.eventStore.reseal([again(2, "reseal"), again(1, "reseal")]);
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => sql.end({ timeout: 5 }));
    await vi.waitFor(async () => {
      const [row] =
        await sql`SELECT count(*)::int AS "waiting" FROM pg_stat_activity WHERE "wait_event_type" = 'Lock' AND "datname" = current_database()`;
      expect(row?.waiting).toBeGreaterThan(0);
    });
    release();
    expect(await transaction).toEqual([]);
    expect(await reseal).toEqual([2, 1]);
    expect(
      (await storage.eventStore.readAll({ afterPosition: 0, limit: 2 })).map(
        ({ payload }) => payload,
      ),
    ).toEqual([{ by: "transaction" }, { by: "transaction" }]);
  });

  it("never reports a version past the events a load from a later version returns", async () => {
    const adapter = fresh();
    const storage = await openStorage(adapter);
    const stream = { aggregateType: "order", aggregateId: "1" };
    await storage.eventStore.append({
      ...stream,
      expectedVersion: 0,
      events: [1, 2].map((version) => pendingEvent({ aggregateId: "1", version })),
    });
    const { tablePrefix } = resolvePostgresqlOptions(adapter.options);
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => sql.end({ timeout: 5 }));
    const db = createPostgresqlDatabase(sql);
    // An append lands between the first and the second statement of the load.
    let statements = 0;
    const store = createPostgresqlEventStore({
      db: {
        ...db,
        all: async (statement, params) => {
          statements += 1;
          if (statements === 2) {
            await storage.eventStore.append({
              ...stream,
              expectedVersion: 2,
              events: [pendingEvent({ aggregateId: "1", version: 3 })],
            });
          }
          return db.all(statement, params);
        },
      },
      table: `"${tablePrefix}events"`,
      eventTypes: "unused",
      eventMarks: "unused",
      lineageNames: "unused",
      lockKey: "unused",
      channel: "unused",
      personalKeys: "unused",
      restrictions: "unused",
      persons: "unused",
    });
    const loaded = await store.load({ ...stream, fromVersion: 2 });
    expect(loaded.events.map((event) => event.version)).toEqual([2]);
    expect(loaded.version).toBe(2);
    expect(statements).toBe(2);
    // From the first event, or from past the head, one statement is enough.
    expect(await store.load(stream)).toMatchObject({ version: 3 });
    expect(statements).toBe(3);
    expect(await store.load({ ...stream, fromVersion: 4 })).toEqual({ events: [], version: 3 });
    expect(statements).toBe(4);
  });

  it.each([
    ["awaited", async (sql: Sql, statement: string) => await sql.unsafe(statement)],
    ["chained", (sql: Sql, statement: string) => sql.unsafe(statement).then((rows) => rows)],
    ["run at once", (sql: Sql, statement: string) => sql.unsafe(statement).execute()],
  ])(
    "lets the app's own SQL, %s, see what its batch of a rebuild wrote before",
    async (_, send) => {
      const adapter = fresh();
      const rebuild = await adapter.rebuildReadModel<ContractRow>({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
        progress: "rebuild:orderSummary:1",
      });
      const shadow = `t${run}_${prefixes}_rm_order_summary__rebuild`;
      const order = { orderId: "1", customerId: "c-1", status: "placed", total: 1 };
      await rebuild.transact(async ({ table, client }) => {
        await table.upsert({ ...order, orderId: "0" });
        await table.update({ orderId: "0" }, { total: 5 });
        await table.update({ orderId: "9" }, { total: 5 });
        await table.upsert(order);
        const raw = client.raw as Sql;
        expect(
          await send(raw, `UPDATE "${shadow}" SET "total" = "total" + 1 RETURNING "total"`),
        ).toHaveLength(2);
        await table.update({ orderId: "1" }, { status: "paid" });
        expect(await send(raw, `SELECT "status" FROM "${shadow}" WHERE "total" = 2`)).toEqual([
          { status: "paid" },
        ]);
      });
      expect(await rebuild.table.findOne({ orderId: "0" })).toMatchObject({ total: 6 });
      await rebuild.abort();
    },
  );

  it("answers a read made with a write after it, neither awaited, as the rows were before", async () => {
    const adapter = fresh();
    const model = await openReadModel(adapter, "orderSummary", contractFields);
    const order = { orderId: "1", customerId: "c-1", status: "placed", total: 1 };
    await model.table.upsert(order);
    await model.transact({
      subscriber: "projection:orderSummary",
      wait: true,
      work: async ({ table }) => {
        const [before] = await Promise.all([
          table.findOne({ orderId: "1" }),
          table.upsert({ ...order, total: 2 }),
        ]);
        expect(before).toEqual(order);
      },
    });
  });

  it("keeps every table in the configured schema", async () => {
    const schema = `s_${run}`;
    const adapter = fresh({ schema });
    await openStorage(adapter);
    const readModel = await openReadModel(adapter, "orderSummary", contractFields);
    const sql = readModel.client.raw as Sql;
    const tables = await sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = ${schema} ORDER BY table_name
    `;
    expect(tables.map((row) => String(row.table_name).replace(/^t[a-z0-9]+_\d+_/, ""))).toEqual([
      "accepted_declaration",
      "checkpoints",
      "dead_letters",
      "disclosures",
      "event_marks",
      "event_types",
      "events",
      "forgotten_recipients",
      "idempotency_keys",
      "inbox",
      "index_keys",
      "lineage_names",
      "migrations",
      "personal_categories",
      "personal_keys",
      "persons",
      "recipients",
      "restricted_persons",
      "restricted_positions",
      "restrictions",
      "rm_order_summary",
      "scheduled_commands",
      "snapshots",
      "subscriber_failures",
      "superseded_keys",
      "tenancy",
      "tenant_fence",
    ]);
  });

  it("reads nothing of what the reader of the global stream passes by, nor past where it stops", async () => {
    const { eventStore } = await fresh().createStorage();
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

  it("round-trips booleans, dates and json through native columns", async () => {
    const fields = {
      id: f.string().primaryKey().notPersonal(),
      active: f.boolean(),
      since: f.date(),
      tags: f.json<readonly string[]>().optional(),
    };
    const adapter = fresh();
    const prefix = `t${run}_${prefixes}_`;
    const { table, client } = await openReadModel<{
      id: string;
      active: boolean;
      since: Date;
      tags?: readonly string[];
    }>(adapter, "flags", fields);
    const since = new Date("2026-03-04T05:06:07.000Z");
    await table.insert({ id: "a", active: true, since, tags: ["x", "y"] });
    await table.insert({ id: "b", active: false, since });
    expect(await table.findMany({ orderBy: { field: "id", direction: "asc" } })).toEqual([
      { id: "a", active: true, since, tags: ["x", "y"] },
      { id: "b", active: false, since },
    ]);
    expect(await table.findMany({ where: { active: false } })).toEqual([
      { id: "b", active: false, since },
    ]);
    await table.update({ id: "b" }, { tags: [] });
    expect(await table.findOne({ id: "b" })).toEqual({ id: "b", active: false, since, tags: [] });
    const [row] = await client.all(
      `SELECT id, tags, since FROM "${prefix}rm_flags" WHERE id = $1`,
      ["a"],
    );
    expect(row).toEqual({ id: "a", tags: ["x", "y"], since });
  });

  it("logs the lifecycle of a rebuild with the tables involved", async () => {
    await closeOpened();
    const adapter = fresh();
    const prefix = `t${run}_${prefixes}_`;
    const logs: unknown[] = [];
    const logger = {
      ...silentLogger,
      info: (message: string, fields?: unknown) => {
        logs.push([message, fields]);
      },
    };
    const args = {
      name: "orderSummary",
      fields: contractFields,
      logger,
      progress: "rebuild:orderSummary:1",
    };
    const committed = await adapter.rebuildReadModel(args);
    await committed.commit({ subscriber: "projection:orderSummary", position: 0 });
    const paused = await adapter.rebuildReadModel(args);
    await paused.transact(({ checkpointStore }) => checkpointStore.set(args.progress, 1));
    await paused.pause();
    const superseded = await adapter.rebuildReadModel(args);
    const aborted = await adapter.rebuildReadModel(args);
    await superseded.abort();
    await aborted.abort();
    const table = `${prefix}rm_order_summary`;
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
    const ports = await openReadModel(adapter, "orderSummary", contractFields);
    const tables = await ports.client.all(
      "SELECT table_name FROM information_schema.tables WHERE table_name LIKE $1 ORDER BY table_name",
      [`${table}%`],
    );
    expect(tables).toEqual([{ tableName: table }]);
  });

  it("evolves a read model table additively and refuses destructive changes", async () => {
    const adapter = fresh();
    const prefix = `t${run}_${prefixes}_`;
    const logs: unknown[] = [];
    const logger = {
      ...silentLogger,
      info: (message: string, fields?: unknown) => {
        logs.push([message, fields]);
      },
    };
    const v1 = { id: f.string().primaryKey().notPersonal(), total: f.number() };
    const first = await openReadModel<{ id: string; total: number }>(adapter, "orders", v1, logger);
    await first.table.insert({ id: "o-1", total: 5 });
    expect(logs).toEqual([]);

    const v2 = {
      ...v1,
      note: f.string().optional().notPersonal(),
      paid: f.boolean().index(),
      at: f.date().optional(),
    };
    const second = await openReadModel<{
      id: string;
      total: number;
      note?: string;
      paid: boolean;
      at?: Date;
    }>(adapter, "orders", v2, logger);
    expect(logs).toEqual([
      ["read model table evolved", { readModel: "orders", table: `${prefix}rm_orders`, added: 4 }],
    ]);
    expect(await second.table.findOne({ id: "o-1" })).toEqual({ id: "o-1", total: 5 });
    const at = new Date("2026-01-01T00:00:00.000Z");
    await second.table.upsert({ id: "o-1", total: 5, paid: true, at });
    expect(await second.table.findOne({ id: "o-1" })).toEqual({
      id: "o-1",
      total: 5,
      paid: true,
      at,
    });
    const third = await openReadModel(adapter, "orders", v2, logger);
    expect(await third.table.count()).toBe(1);
    expect(logs).toHaveLength(1);

    await expect(
      adapter.createReadModel({
        name: "orders",
        fields: { id: f.string().primaryKey().notPersonal() },
        logger: silentLogger,
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(
      adapter.createReadModel({
        name: "orders",
        fields: { ...v2, total: f.string().notPersonal() },
        logger: silentLogger,
      }),
    ).rejects.toThrow(/Changing a field's type needs a rebuild: run `bounda rebuild orders`/);
  });

  it("orders the text of a table made with the database's collation by code point once reopened", async () => {
    const adapter = fresh();
    const table = `t${run}_${prefixes}_rm_labels`;
    const evolved: unknown[] = [];
    const logger = {
      ...silentLogger,
      info: (message: string, fields?: unknown) => {
        evolved.push([message, fields]);
      },
    };
    const fields = {
      id: f.string().primaryKey().notPersonal(),
      label: f.string().index().notPersonal(),
      rank: f.number(),
    };
    type Label = { id: string; label: string; rank: number };
    const first = await openReadModel<Label>(adapter, "labels", fields);
    const raw = first.client.raw as Sql;
    for (const column of ["id", "label"]) {
      await raw.unsafe(
        `ALTER TABLE "${table}" ALTER COLUMN "${column}" TYPE text COLLATE "default"`,
      );
    }
    for (const [index, id] of ["b", "B", "á", "a"].entries()) {
      await first.table.insert({ id, label: id, rank: index });
    }
    const collations = async () =>
      (
        await raw.unsafe(
          `SELECT "column_name", "collation_name" FROM information_schema.columns WHERE "table_name" = $1 ORDER BY "ordinal_position"`,
          [table],
        )
      ).map((column) => [column.column_name, column.collation_name]);
    expect(await collations()).toEqual([
      ["id", null],
      ["label", null],
      ["rank", null],
    ]);

    const second = await openReadModel<Label>(adapter, "labels", fields, logger);
    expect(evolved).toEqual([
      ["read model table evolved", { readModel: "labels", table, added: 2 }],
    ]);
    expect(await collations()).toEqual([
      ["id", "C"],
      ["label", "C"],
      ["rank", null],
    ]);
    const ordered = await second.table.findMany({ orderBy: { field: "label", direction: "asc" } });
    expect(ordered).toEqual([
      { id: "B", label: "B", rank: 1 },
      { id: "a", label: "a", rank: 3 },
      { id: "b", label: "b", rank: 0 },
      { id: "á", label: "á", rank: 2 },
    ]);
    await openReadModel<Label>(adapter, "labels", fields, logger);
    expect(evolved).toHaveLength(1);
  });

  it("refuses a moved primary key, and indexes a field newly unique once", async () => {
    const adapter = fresh();
    const evolved: string[] = [];
    const logger = {
      ...silentLogger,
      info: (message: string) => {
        evolved.push(message);
      },
    };
    const open = (fields: Parameters<PostgresqlAdapter["createReadModel"]>[0]["fields"]) =>
      openReadModel<{ id: string; email: string }>(adapter, "people", fields, logger);
    const first = await open({
      id: f.string().primaryKey().notPersonal(),
      email: f.string().notPersonal(),
    });
    await first.table.insert({ id: "1", email: "a@example.com" });
    await expect(
      open({ id: f.string().notPersonal(), email: f.string().primaryKey().notPersonal() }),
    ).rejects.toThrow(/Moving the primary key needs a rebuild/);
    const unique = {
      id: f.string().primaryKey().notPersonal(),
      email: f.string().unique().notPersonal(),
    };
    const second = await open(unique);
    await expect(second.table.insert({ id: "2", email: "a@example.com" })).rejects.toThrow();
    await open(unique);
    expect(evolved.filter((message) => message === "read model table evolved")).toHaveLength(1);
    await expect(
      open({ id: f.string().primaryKey().notPersonal(), email: f.string().notPersonal() }),
    ).rejects.toThrow(/Dropping `unique\(\)` needs a rebuild/);
  });

  it("lets instances that start together create and evolve the same tables one after the other", async () => {
    const schema = `boot_${run}`;
    const instance = () => fresh({ schema, tablePrefix: "bounda_" });
    await Promise.all(Array.from({ length: 4 }, () => openStorage(instance())));
    const v1 = { id: f.string().primaryKey().notPersonal() };
    await Promise.all(Array.from({ length: 4 }, () => openReadModel(instance(), "people", v1)));
    const v2 = {
      ...v1,
      note: f.string().optional().notPersonal(),
      city: f.string().optional().index().notPersonal(),
    };
    await Promise.all(Array.from({ length: 4 }, () => openReadModel(instance(), "people", v2)));
  });

  it("opens a store whose tables already exist without waiting for the schema's lock", async () => {
    const schema = `held_${run}`;
    const fields = { id: f.string().primaryKey().notPersonal() };
    await openStorage(fresh({ schema, tablePrefix: "bounda_" }));
    const adapter = fresh({ schema, tablePrefix: "bounda_" });
    await openReadModel(adapter, "people", fields);
    const holder = postgres(url, { max: 1, onnotice: () => undefined });
    try {
      await holder`SELECT pg_advisory_lock(hashtext(${`bounda:${schema}:schema`}))`;
      await openStorage(adapter);
      await openReadModel(adapter, "people", fields);
    } finally {
      await holder.end({ timeout: 5 });
    }
  }, 10_000);

  it("indexes the storage tables as their reads need", async () => {
    await openStorage();
    const prefix = `t${run}_${prefixes}_`;
    const sql = postgres(url, { max: 1 });
    try {
      const indexes = await sql<{ indexdef: string }[]>`
        SELECT "indexdef" FROM pg_indexes
        WHERE "schemaname" = current_schema() AND starts_with("tablename", ${prefix})
        ORDER BY "indexname"`;
      expect(indexes.map(({ indexdef }) => indexdef.replaceAll(prefix, ""))).toEqual([
        "CREATE UNIQUE INDEX accepted_declaration_pkey ON public.accepted_declaration USING btree (scope)",
        "CREATE UNIQUE INDEX checkpoints_pkey ON public.checkpoints USING btree (subscriber)",
        'CREATE INDEX dead_letters_id_bytes_idx ON public.dead_letters USING btree (id COLLATE "C")',
        "CREATE INDEX dead_letters_listing_idx ON public.dead_letters USING btree (status, first_failed_at, id)",
        "CREATE INDEX dead_letters_person_idx ON public.dead_letters USING btree (person)",
        "CREATE INDEX dead_letters_persons_idx ON public.dead_letters USING gin (persons jsonb_path_ops)",
        "CREATE UNIQUE INDEX dead_letters_pkey ON public.dead_letters USING btree (id)",
        "CREATE INDEX dead_letters_read_persons_idx ON public.dead_letters USING gin (read_persons jsonb_path_ops)",
        "CREATE INDEX dead_letters_resolved_idx ON public.dead_letters USING btree (resolved_at, id) WHERE (resolved_at IS NOT NULL)",
        "CREATE INDEX dead_letters_state_person_idx ON public.dead_letters USING btree (state_person) WHERE (state_person IS NOT NULL)",
        "CREATE UNIQUE INDEX disclosures_pkey ON public.disclosures USING btree (person, port, implementation, recipient, country, laws, category)",
        "CREATE UNIQUE INDEX event_marks_pkey ON public.event_marks USING btree (aggregate_type, type, fingerprint)",
        "CREATE UNIQUE INDEX event_types_pkey ON public.event_types USING btree (aggregate_type, type, schema_version)",
        "CREATE UNIQUE INDEX events_aggregate_type_aggregate_id_version_key ON public.events USING btree (aggregate_type, aggregate_id, version)",
        "CREATE UNIQUE INDEX events_id_key ON public.events USING btree (id)",
        'CREATE INDEX events_person_idx ON public.events USING btree (person, "position")',
        'CREATE UNIQUE INDEX events_pkey ON public.events USING btree ("position")',
        "CREATE UNIQUE INDEX forgotten_recipients_pkey ON public.forgotten_recipients USING btree (port, implementation, recipient, country, laws, status, category)",
        "CREATE INDEX idempotency_keys_expires_at_idx ON public.idempotency_keys USING btree (expires_at)",
        'CREATE INDEX idempotency_keys_key_bytes_idx ON public.idempotency_keys USING btree (key COLLATE "C")',
        "CREATE INDEX idempotency_keys_persons_idx ON public.idempotency_keys USING gin (persons jsonb_path_ops)",
        "CREATE UNIQUE INDEX idempotency_keys_pkey ON public.idempotency_keys USING btree (key)",
        "CREATE UNIQUE INDEX inbox_pkey ON public.inbox USING btree (handler, event_id)",
        "CREATE UNIQUE INDEX index_keys_pkey ON public.index_keys USING btree (scope)",
        "CREATE UNIQUE INDEX lineage_names_pkey ON public.lineage_names USING btree (kind, scope, name)",
        "CREATE UNIQUE INDEX migrations_pkey ON public.migrations USING btree (scope, version)",
        "CREATE UNIQUE INDEX personal_categories_pkey ON public.personal_categories USING btree (category)",
        "CREATE INDEX personal_keys_due_idx ON public.personal_keys USING btree (category, last_active_at) WHERE (last_active_at IS NOT NULL)",
        "CREATE INDEX personal_keys_held_idx ON public.personal_keys USING btree (held_until) WHERE (held_until IS NOT NULL)",
        "CREATE UNIQUE INDEX personal_keys_in_force_idx ON public.personal_keys USING btree (person, category) WHERE (retained_since IS NULL)",
        "CREATE INDEX personal_keys_kid_idx ON public.personal_keys USING btree (kid, person)",
        'CREATE INDEX personal_keys_person_bytes_idx ON public.personal_keys USING btree (person COLLATE "C")',
        "CREATE UNIQUE INDEX personal_keys_pkey ON public.personal_keys USING btree (person, fingerprint)",
        "CREATE INDEX personal_keys_retained_idx ON public.personal_keys USING btree (retained_since) WHERE (retained_since IS NOT NULL)",
        "CREATE INDEX persons_held_idx ON public.persons USING btree (held_until) WHERE ((last_active_at IS NOT NULL) AND (forgotten_at IS NULL) AND (restricted_since IS NULL) AND (held_until IS NOT NULL))",
        "CREATE INDEX persons_idle_idx ON public.persons USING btree (last_active_at, person) WHERE ((last_active_at IS NOT NULL) AND (forgotten_at IS NULL) AND (restricted_since IS NULL))",
        'CREATE INDEX persons_person_bytes_idx ON public.persons USING btree (person COLLATE "C")',
        "CREATE UNIQUE INDEX persons_pkey ON public.persons USING btree (person)",
        "CREATE UNIQUE INDEX recipients_pkey ON public.recipients USING btree (port, implementation)",
        "CREATE UNIQUE INDEX restricted_persons_pkey ON public.restricted_persons USING btree (person, source, category)",
        "CREATE UNIQUE INDEX restricted_positions_pkey ON public.restricted_positions USING btree (person)",
        "CREATE UNIQUE INDEX restrictions_pkey ON public.restrictions USING btree (person, ground, category, by)",
        "CREATE INDEX scheduled_commands_claimed_at_idx ON public.scheduled_commands USING btree (claimed_at) WHERE (claimed_at IS NOT NULL)",
        "CREATE INDEX scheduled_commands_execute_at_idx ON public.scheduled_commands USING btree (execute_at)",
        'CREATE INDEX scheduled_commands_key_bytes_idx ON public.scheduled_commands USING btree (dedupe_key COLLATE "C")',
        "CREATE INDEX scheduled_commands_persons_idx ON public.scheduled_commands USING gin (persons jsonb_path_ops)",
        "CREATE UNIQUE INDEX scheduled_commands_pkey ON public.scheduled_commands USING btree (dedupe_key)",
        "CREATE INDEX scheduled_commands_unclaimed_idx ON public.scheduled_commands USING btree (execute_at) WHERE (claimed_at IS NULL)",
        "CREATE INDEX snapshots_persons_idx ON public.snapshots USING gin (persons jsonb_path_ops)",
        "CREATE UNIQUE INDEX snapshots_pkey ON public.snapshots USING btree (aggregate_type, aggregate_id)",
        "CREATE UNIQUE INDEX subscriber_failures_pkey ON public.subscriber_failures USING btree (subscriber)",
        "CREATE UNIQUE INDEX superseded_keys_pkey ON public.superseded_keys USING btree (person, fingerprint)",
        "CREATE INDEX superseded_keys_successor_idx ON public.superseded_keys USING btree (person, successor)",
        "CREATE UNIQUE INDEX tenancy_pkey ON public.tenancy USING btree (scope)",
        "CREATE UNIQUE INDEX tenant_fence_pkey ON public.tenant_fence USING btree (scope)",
      ]);
    } finally {
      await sql.end();
    }
  });

  it("hands back a rebuild's use of the pool however the rebuild ends", async () => {
    for (const ending of ["commit", "abort", "pause"] as const) {
      const adapter = fresh();
      const storage = await adapter.createStorage();
      const rebuild = await adapter.rebuildReadModel({
        name: "orderSummary",
        fields: contractFields,
        logger: silentLogger,
        progress: "rebuild:orderSummary:0000000000000001",
      });
      if (ending === "commit") {
        await rebuild.commit({ subscriber: "projection:orderSummary", position: 0 });
      } else {
        await rebuild[ending]();
      }
      await storage.close();
      await expect(storage.eventStore.lastPosition()).rejects.toThrow();
    }
  });

  it("shares one pool between storage and read models until the last close", async () => {
    const adapter = fresh();
    const storage = await adapter.createStorage();
    const readModel = await adapter.createReadModel({
      name: "orderSummary",
      fields: contractFields,
      logger: silentLogger,
    });
    await storage.close();
    await storage.eventStore.append({
      aggregateType: "order",
      aggregateId: "1",
      expectedVersion: 0,
      events: [pendingEvent({ aggregateId: "1", version: 1 })],
    });
    expect(await storage.eventStore.lastPosition()).toBe(1);
    await readModel.close();
    await expect(storage.eventStore.lastPosition()).rejects.toThrow();
  });

  it("hands back its use of the pool when a read model or a rebuild fails to open", async () => {
    const adapter = fresh();
    const orders = { id: f.string().primaryKey().notPersonal(), total: f.number() };
    const open = await adapter.createReadModel({
      name: "orders",
      fields: orders,
      logger: silentLogger,
    });
    await expect(
      adapter.createReadModel({
        name: "orders",
        fields: { id: f.string().primaryKey().notPersonal() },
        logger: silentLogger,
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    await expect(
      adapter.rebuildReadModel({
        name: "orders",
        fields: {
          id: f.string().primaryKey().notPersonal(),
          "not an identifier": f.string().notPersonal(),
        },
        logger: silentLogger,
        progress: "rebuild:orders:1",
      }),
    ).rejects.toBeInstanceOf(ConfigurationError);
    const raw = open.client.raw as Sql;
    await open.close();
    await expect(raw`SELECT 1`).rejects.toThrow();
  });
});

describe("the store a PostgreSQL forget ledger tells", () => {
  it("is one for every adapter with the same options, whichever tenant, and another for others", async () => {
    const url = "postgres://u:p@h:5432/db";
    const opened = await Promise.all([
      postgresql({ url }).createForgetLedger({ tenant: "acme" }),
      postgresql({ url }).createForgetLedger({ tenant: "globex" }),
      postgresql({ url, schema: "other" }).createForgetLedger({ tenant: "acme" }),
    ]);
    try {
      const [first, second, other] = opened.map(({ storeId }) => storeId);
      expect(first).toBeDefined();
      expect(second).toBe(first);
      expect(other).not.toBe(first);
      // It never carries the options, which may hold a password.
      expect(JSON.stringify(first)).not.toContain("p@h");
    } finally {
      for (const ledger of opened) await ledger.close?.();
    }
  });
});

describe("resolvePostgresqlOptions", () => {
  it("fills defaults and drops undefined parts", () => {
    expect(resolvePostgresqlOptions({ url: "postgres://u:p@h:5432/db" })).toEqual({
      url: "postgres://u:p@h:5432/db",
      schema: "public",
      isSchemaNamed: false,
      tablePrefix: "bounda_",
      maxConnections: 10,
    });
    const parts = resolvePostgresqlOptions({
      host: "h",
      database: "db",
      user: "u",
      schema: "app",
      maxConnections: 2,
    });
    expect(parts).toEqual({
      host: "h",
      database: "db",
      user: "u",
      schema: "app",
      isSchemaNamed: true,
      tablePrefix: "bounda_",
      maxConnections: 2,
    });
    expect(parts).not.toHaveProperty("port");
    expect(parts).not.toHaveProperty("password");
    expect(parts).not.toHaveProperty("ssl");
    expect(
      resolvePostgresqlOptions({
        host: "h",
        port: 5433,
        database: "db",
        user: "u",
        password: "p",
        ssl: true,
        tablePrefix: "x_",
      }),
    ).toEqual({
      host: "h",
      port: 5433,
      database: "db",
      user: "u",
      password: "p",
      ssl: true,
      schema: "public",
      isSchemaNamed: false,
      tablePrefix: "x_",
      maxConnections: 10,
    });
  });
});

interface OrderState {
  readonly status: "new" | "placed" | "paid";
}

interface Row {
  readonly orderId: string;
  readonly status: string;
  readonly total: number;
}

const registry = {
  aggregates: {
    order: {
      state: { initialState: { status: "new" } satisfies OrderState },
      events: {
        orderPlaced: {
          payload: ({ z }: PayloadArgs) => z.object({ total: z.number() }),
          evolve: ({ state }: { state: OrderState }) => ({ ...state, status: "placed" as const }),
        },
        orderPaid: {
          evolve: ({ state }: { state: OrderState }) => ({ ...state, status: "paid" as const }),
        },
      },
      commands: {
        placeOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()), total: z.number() }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { total: number } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.orderPlaced?.({ total: command.payload.total })],
          },
        },
        payOrder: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ orderId: notPersonal(z.string()) }),
            handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
              events.orderPaid?.(),
            ],
          },
        },
      },
      policies: {
        payOnOrderPlaced: {
          module: {
            handler: async ({
              event,
              commands,
            }: {
              event: { aggregateId: string };
              commands: { payOrder: (payload: { orderId: string }) => Promise<unknown> };
            }) => {
              await commands.payOrder({ orderId: event.aggregateId });
            },
          },
        },
      },
      processes: {},
      literals: {},
    },
  },
  readModels: {
    orderSummary: {
      view: {
        fields: ({ f: fields }: FieldsArgs) => ({
          orderId: fields.string().primaryKey().notPersonal(),
          status: fields.string().notPersonal(),
          total: fields.number(),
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
          repository: ({
            orderId,
            client,
          }: {
            orderId: string;
            client: { get: (sql: string, params: unknown[]) => Promise<Row | null> };
          }) =>
            client.get(
              `SELECT order_id, status, total FROM "app_${run}_rm_order_summary" WHERE order_id = $1`,
              [orderId],
            ),
          handler: ({ repositoryData }: { repositoryData: Row | null }) => repositoryData,
        },
      },
      literals: {},
    },
  },
} as const satisfies Registry;

interface CustomerRow {
  readonly customerId: string;
  readonly email?: string;
}

const customers = {
  aggregates: {
    customer: {
      state: { initialState: { email: null as string | null } },
      events: {
        customerRegistered: {
          payload: ({ z, personal }: EventPayloadArgs) => z.object({ email: personal(z.email()) }),
          evolve: ({ event }: { event: { payload: { email: string | null } } }) => ({
            email: event.payload.email,
          }),
        },
        customerGreeted: {
          payload: ({ z, notPersonal }: EventPayloadArgs) =>
            z.object({ to: notPersonal(z.string().nullable()) }),
          evolve: ({ state }: { state: { email: string | null } }) => state,
        },
      },
      commands: {
        registerCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()), email: notPersonal(z.email()) }),
            handler: ({
              command,
              events,
            }: {
              command: { payload: { email: string } };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.customerRegistered?.({ email: command.payload.email })],
          },
        },
        greetCustomer: {
          module: {
            payload: ({ z, notPersonal }: CommandPayloadArgs) =>
              z.object({ customerId: notPersonal(z.string()) }),
            handler: ({
              state,
              events,
            }: {
              state: { email: string | null };
              events: Record<string, (payload?: unknown) => unknown>;
            }) => [events.customerGreeted?.({ to: state.email })],
          },
        },
      },
      policies: {},
      processes: {},
      literals: {},
    },
  },
  readModels: {
    customerDirectory: {
      view: {
        fields: ({ f: fields }: FieldsArgs) => ({
          customerId: fields.string().primaryKey().person(),
          email: fields.string().optional().personal(),
        }),
      },
      projections: {
        customer: {
          customerRegistered: {
            project: async ({
              event,
              table,
            }: {
              event: { aggregateId: string; payload: { email: string | null } };
              table: Table<CustomerRow>;
            }) => {
              const { email } = event.payload;
              await table.upsert({
                customerId: event.aggregateId,
                ...(email === null ? {} : { email }),
              });
            },
          },
        },
        bounda: {
          personalDataForgotten: {
            project: async ({
              event,
              table,
            }: {
              event: PersonalDataForgottenEvent;
              table: Table<CustomerRow>;
            }) => {
              await table.delete({ customerId: event.payload.personId });
            },
          },
        },
      },
      queries: {},
      literals: {},
    },
  },
} as const satisfies Registry;

describe.skipIf(testDatabase === null)("a person forgotten on PostgreSQL", () => {
  it("leaves nothing of theirs readable in any table, and expectForgotten names an event that copied it unmarked", async () => {
    const { app } = await createTestApp({
      registry: customers,
      adapter: postgresql({ url, schema: `forgotten_${run}`, maxConnections: 3 }),
    });
    await app.commands.registerCustomer({ customerId: "c-1", email: "ana@example.com" });
    await app.commands.registerCustomer({ customerId: "c-2", email: "bo@example.com" });
    await app.commands.greetCustomer({ customerId: "c-2" });
    await app.runUntilIdle();
    await app.forget("c-1");
    await app.forget("c-2");
    await app.runUntilIdle();
    // A table of the schema that is not Bounda's is not the runtime's to answer for.
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    await sql.unsafe(
      `CREATE TABLE "forgotten_${run}"."notes" ("note" text); INSERT INTO "forgotten_${run}"."notes" VALUES ('ana@example.com')`,
    );
    await sql.end();
    await expectForgotten(app, "c-1");
    const error = await expectForgotten(app, "c-2").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(NotForgottenError);
    expect(error).toMatchObject({
      found: [
        { value: "bo@example.com", store: "bounda_events", row: "position=3", field: "payload.to" },
      ],
    });
    await app.stop();
  });
});

const refusingRegistry = (runs: string[]) =>
  ({
    aggregates: {
      order: {
        ...registry.aggregates.order,
        policies: {
          refuseOnOrderPlaced: {
            module: {
              handler: async ({ event }: { event: { aggregateId: string } }) => {
                runs.push(event.aggregateId);
                await new Promise((resolve) => setTimeout(resolve, 20));
                throw new ValidationError("refused", []);
              },
            },
          },
        },
        literals: {},
      },
    },
    readModels: {},
  }) as const satisfies Registry;

describe.skipIf(testDatabase === null)("an app on the postgresql adapter", () => {
  it("hands each policy attempt to one of two instances on the same store, with its give-up written once", async () => {
    const runs: string[] = [];
    const prefix = `two_${run}_`;
    const registry = refusingRegistry(runs);
    const runtime = {
      policies: { retry: { strategy: "none" } },
      personalData: createTestKeys(),
    } as const;
    const first = await createTestApp({
      registry,
      adapter: postgresql({ url, tablePrefix: prefix, maxConnections: 3 }),
      config: { runtime },
    });
    const second = await createTestApp({
      registry,
      adapter: postgresql({ url, tablePrefix: prefix, maxConnections: 3 }),
      config: { runtime },
    });
    for (const orderId of ["o-1", "o-2", "o-3", "o-4"]) {
      await first.app.commands.placeOrder({ orderId, total: 1 });
    }

    await Promise.all([first.app.runUntilIdle(), second.app.runUntilIdle()]);
    await Promise.all([first.app.runUntilIdle(), second.app.runUntilIdle()]);

    expect([...runs].sort()).toEqual(["o-1", "o-2", "o-3", "o-4"]);
    expect(await first.app.deadLetters.count()).toBe(4);
    expect((await first.app.getLag()).maxLag).toBe(0);
    expect((await second.app.getLag()).maxLag).toBe(0);
    await first.app.stop();
    await second.app.stop();
  });

  it("runs commands, policies, projections, scheduled commands and SQL queries end to end", async () => {
    const { app, clock } = await createTestApp({
      registry,
      adapter: postgresql({ url, tablePrefix: `app_${run}_`, maxConnections: 5 }),
    });
    await app.commands.placeOrder({ orderId: "o-1", total: 42 });
    await app.commands.placeOrder({ orderId: "o-2", total: 7 }, { delay: "1h" });
    await app.runUntilIdle();
    expect(await app.queries.getOrder({ orderId: "o-1" })).toEqual({
      orderId: "o-1",
      status: "paid",
      total: 42,
    });
    expect(await app.queries.getOrder({ orderId: "o-2" })).toBeNull();

    clock.advance(3_600_000);
    await app.runUntilIdle();
    expect(await app.queries.getOrder({ orderId: "o-2" })).toMatchObject({ status: "paid" });
    expect((await app.getLag()).maxLag).toBe(0);
    await app.stop();
  });
});

interface StatusRow {
  readonly orderId: string;
  readonly status: string;
}

interface CountRow {
  readonly id: string;
  readonly placed: number;
}

interface HoldProjection {
  (): Promise<void>;
}

const statusRegistry = (hold: HoldProjection = async () => {}) =>
  ({
    aggregates: {
      order: {
        state: { initialState: {} },
        events: {
          orderPlaced: { evolve: ({ state }: { state: object }) => state },
          orderCancelled: { evolve: ({ state }: { state: object }) => state },
        },
        commands: {
          placeOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ orderId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
                events.orderPlaced?.(),
              ],
            },
          },
          cancelOrder: {
            module: {
              payload: ({ z, notPersonal }: CommandPayloadArgs) =>
                z.object({ orderId: notPersonal(z.string()) }),
              handler: ({ events }: { events: Record<string, (payload?: unknown) => unknown> }) => [
                events.orderCancelled?.(),
              ],
            },
          },
        },
        policies: {},
        processes: {},
        literals: {},
      },
    },
    readModels: {
      orderStatus: {
        view: {
          fields: ({ f: fields }: FieldsArgs) => ({
            orderId: fields.string().primaryKey().notPersonal(),
            status: fields.string().notPersonal(),
          }),
        },
        projections: {
          order: {
            orderPlaced: {
              project: async ({
                event,
                table,
              }: {
                event: { aggregateId: string };
                table: Table<StatusRow>;
              }) => {
                await hold();
                await table.upsert({ orderId: event.aggregateId, status: "placed" });
              },
            },
            orderCancelled: {
              project: async ({
                event,
                table,
              }: {
                event: { aggregateId: string };
                table: Table<StatusRow>;
              }) => {
                await table.update({ orderId: event.aggregateId }, { status: "cancelled" });
              },
            },
          },
        },
        queries: {},
        literals: {},
      },
    },
  }) as const satisfies Registry;

const counterRegistry = (failOnce: { failed: boolean }) =>
  ({
    aggregates: statusRegistry().aggregates,
    readModels: {
      orderCount: {
        view: {
          fields: ({ f: fields }: FieldsArgs) => ({
            id: fields.string().primaryKey().notPersonal(),
            placed: fields.number(),
          }),
        },
        projections: {
          order: {
            orderPlaced: {
              project: async ({ table }: { table: Table<CountRow> }) => {
                const row = await table.findOne({ id: "all" });
                await table.upsert({ id: "all", placed: (row?.placed ?? 0) + 1 });
              },
            },
            orderCancelled: {
              project: async () => {
                if (failOnce.failed) return;
                failOnce.failed = true;
                throw new Error("transient");
              },
            },
          },
        },
        queries: {},
        literals: {},
      },
    },
  }) as const satisfies Registry;

describe.skipIf(testDatabase === null)("projections on postgresql", () => {
  it("keeps a read model right when a slower instance applies a batch another already moved past", async () => {
    await closeOpened();
    const tablePrefix = `race_${run}_`;
    const adapter = () => postgresql({ url, tablePrefix, maxConnections: 3 });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = (): void => {};
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const config = { runtime: { personalData: createTestKeys() } };
    const fast = await createTestApp({ registry: statusRegistry(), adapter: adapter(), config });
    const slow = await createTestApp({
      registry: statusRegistry(async () => {
        entered();
        await gate;
      }),
      adapter: adapter(),
      config,
    });

    const { table, client } = await openReadModel<StatusRow>(adapter(), "orderStatus", {
      orderId: f.string().primaryKey().notPersonal(),
      status: f.string().notPersonal(),
    });
    const sql = client.raw as Sql;
    const waitingForLock = async () =>
      (
        await sql`SELECT count(*)::int AS "n" FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
      )[0]?.n;

    await fast.app.commands.placeOrder({ orderId: "r" });
    const lagging = slow.app.catchUpReadModels();
    await holding;
    await fast.app.commands.cancelOrder({ orderId: "r" });
    const waiting = fast.app.catchUpReadModels();
    await vi.waitFor(async () => expect(await waitingForLock()).toBe(1), { timeout: 5_000 });
    release();
    await Promise.all([lagging, waiting]);
    const lag = await fast.app.getLag();
    await Promise.all([fast.app.stop(), slow.app.stop()]);
    expect({ row: await table.findOne({ orderId: "r" }), maxLag: lag.maxLag }).toEqual({
      row: { orderId: "r", status: "cancelled" },
      maxLag: 0,
    });
  });

  it("applies every event of a redelivered batch once, even to a read-modify-write projection", async () => {
    await closeOpened();
    const tablePrefix = `redeliver_${run}_`;
    const adapter = () => postgresql({ url, tablePrefix, maxConnections: 3 });
    const { app, clock } = await createTestApp({
      registry: counterRegistry({ failed: false }),
      adapter: adapter(),
    });

    await app.commands.placeOrder({ orderId: "r" });
    await app.commands.cancelOrder({ orderId: "r" });
    await app.catchUpReadModels();
    clock.advance(1_000);
    await app.catchUpReadModels();

    const { table } = await openReadModel<CountRow>(adapter(), "orderCount", {
      id: f.string().primaryKey().notPersonal(),
      placed: f.number(),
    });
    const lag = await app.getLag();
    await app.stop();
    expect({ row: await table.findOne({ id: "all" }), maxLag: lag.maxLag }).toEqual({
      row: { id: "all", placed: 1 },
      maxLag: 0,
    });
  });

  it("rolls hand-written SQL on client.raw back with the rest of the batch", async () => {
    await closeOpened();
    const adapter = fresh();
    const prefix = `t${run}_${prefixes}_`;
    const ports = await openReadModel<StatusRow>(adapter, "orderStatus", {
      orderId: f.string().primaryKey().notPersonal(),
      status: f.string().notPersonal(),
    });
    await expect(
      ports.transact({
        subscriber: "projection:orderStatus",
        wait: true,
        work: async ({ client, checkpointStore }) => {
          const tx = client.raw as Sql;
          await tx.unsafe(
            `INSERT INTO "${prefix}rm_order_status" (order_id, status) VALUES ('r', 'x')`,
          );
          expect(await client.get(`SELECT * FROM "${prefix}rm_order_status"`)).toEqual({
            orderId: "r",
            status: "x",
          });
          await checkpointStore.compareAndSet("projection:orderStatus", 0, 1);
          throw new Error("later projection failed");
        },
      }),
    ).rejects.toThrow("later projection failed");
    expect(await ports.table.count()).toBe(0);
    expect(await ports.checkpointStore.get("projection:orderStatus")).toBe(0);
  });

  it("projects on a pool of one connection without waiting on itself", async () => {
    await closeOpened();
    const { app } = await createTestApp({
      registry: statusRegistry(),
      adapter: postgresql({ url, tablePrefix: `single_${run}_`, maxConnections: 1 }),
    });
    await app.commands.placeOrder({ orderId: "r" });
    await app.commands.cancelOrder({ orderId: "r" });
    await app.runUntilIdle();
    const lag = await app.getLag();
    await app.stop();
    expect(lag.maxLag).toBe(0);
  });

  it("keeps a newer rebuild and a rebuild's swap waiting on the lock of what is in flight", async () => {
    await closeOpened();
    const adapter = fresh();
    const fields = {
      orderId: f.string().primaryKey().notPersonal(),
      status: f.string().notPersonal(),
    };
    const ports = await openReadModel<StatusRow>(adapter, "orderStatus", fields);
    const probe = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => probe.end());
    const waiting = async () =>
      (
        await probe`SELECT count(*)::int AS "n" FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
      )[0]?.n;
    const gate = () => {
      let open = (): void => {};
      const opened = new Promise<void>((resolve) => {
        open = resolve;
      });
      return { opened, open };
    };
    const args = {
      name: "orderStatus",
      fields,
      logger: silentLogger,
      progress: "rebuild:orderStatus:1",
    };

    const older = await adapter.rebuildReadModel<StatusRow>(args);
    const held = gate();
    const entered = gate();
    const batch = older.transact(async ({ table, checkpointStore }) => {
      await table.upsert({ orderId: "r", status: "placed" });
      await checkpointStore.set(args.progress, 1);
      entered.open();
      await held.opened;
    });
    await entered.opened;
    const opening = adapter.rebuildReadModel<StatusRow>(args);
    await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 5_000 });
    held.open();
    await batch;
    const newer = await opening;
    expect({ resumed: newer.resumed, position: newer.position }).toEqual({
      resumed: true,
      position: 1,
    });

    const projecting = gate();
    const inside = gate();
    const projection = ports.transact({
      subscriber: "projection:orderStatus",
      wait: true,
      work: async ({ table }) => {
        await table.upsert({ orderId: "r", status: "cancelled" });
        inside.open();
        await projecting.opened;
      },
    });
    await inside.opened;
    const committing = newer.commit({ subscriber: "projection:orderStatus", position: 1 });
    await vi.waitFor(async () => expect(await waiting()).toBe(1), { timeout: 5_000 });
    projecting.open();
    await Promise.all([projection, committing]);
    await older.abort();
    expect(await ports.table.findMany()).toEqual([{ orderId: "r", status: "placed" }]);
    expect(await ports.checkpointStore.get("projection:orderStatus")).toBe(1);
  });

  it("reads its own writes behind a worker holding the projection without queueing on its lock", async () => {
    await closeOpened();
    const tablePrefix = `ryw_${run}_`;
    const adapter = () => postgresql({ url, tablePrefix, maxConnections: 2 });
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = (): void => {};
    const holding = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const worker = await createApp({
      registry: statusRegistry(async () => {
        entered();
        await gate;
      }),
      config: { storage: adapter() },
    });
    const web = readYourWrites(
      await createApp({
        registry: statusRegistry(),
        config: { storage: adapter(), runtime: { role: "web" } },
      }),
    );
    const probe = postgres(url, { max: 1, onnotice: () => undefined });
    closers.push(() => probe.end());
    const waiting = async () =>
      (
        await probe`SELECT count(*)::int AS "n" FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`
      )[0]?.n;

    await worker.commands.placeOrder({ orderId: "r" });
    const projecting = worker.catchUpReadModels();
    await holding;
    let answered = false;
    const cancelled = web.commands.cancelOrder({ orderId: "r" }).then((result) => {
      answered = true;
      return result;
    });
    const samples: unknown[] = [];
    for (let sample = 0; sample < 10; sample += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      samples.push(await waiting());
    }
    expect({ answered, samples }).toEqual({ answered: false, samples: Array(10).fill(0) });
    release();
    await projecting;
    expect(await cancelled).toMatchObject({ position: 2 });

    const { table } = await openReadModel<StatusRow>(adapter(), "orderStatus", {
      orderId: f.string().primaryKey().notPersonal(),
      status: f.string().notPersonal(),
    });
    await Promise.all([worker.stop(), web.stop()]);
    expect(await table.findOne({ orderId: "r" })).toEqual({ orderId: "r", status: "cancelled" });
  });
});
