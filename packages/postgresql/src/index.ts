import {
  type Adapter,
  type CreateReadModelArgs,
  type CreateReadModelRebuildArgs,
  placementOf,
  type SchemaScopeName,
  type Storage,
  type StorageTransaction,
} from "@bounda-dev/core/adapter";
import {
  checkSchemasCurrent,
  createSqlAcceptedDeclarationStore,
  createSqlCheckpointStore,
  createSqlForgetLedger,
  createSqlIndexKeyStore,
  createSqlPersonalKeyStore,
  createSqlPersonStore,
  createSqlRecipientStore,
  createSqlSubscriberFailureStore,
  createSqlTenancyStore,
  createSqlTenantFence,
  createSqlTenantKeyStore,
  inspectSqlTable,
  type PendingEventTypes,
  pendingEventTypes,
  postgresqlDialect,
  quoteName,
  recordEventTypesStatements,
  runInOrder,
  type SqlTransaction,
} from "@bounda-dev/core/adapter/sql";
import { connectPostgresql, type PostgresqlConnection, type PostgresqlPool } from "./connection.ts";
import type { PostgresqlDatabase } from "./database.ts";
import { createPostgresqlDeadLetterStore } from "./dead-letter-store.ts";
import { createPostgresqlEventNotifier } from "./event-notifier.ts";
import { createPostgresqlEventStore } from "./event-store.ts";
import { createPostgresqlIdempotencyStore } from "./idempotency-store.ts";
import { createPostgresqlInboxLedger } from "./inbox-ledger.ts";
import {
  migratePostgresql,
  postgresqlSchemaScopesFor,
  readPostgresqlSchemaVersions,
} from "./migrations.ts";
import { type PostgresqlOptions, resolvePostgresqlOptions } from "./options.ts";
import {
  dropPostgresqlReadModel,
  openPostgresqlReadModel,
  rebuildPostgresqlReadModel,
} from "./read-model.ts";
import { createPostgresqlScheduler } from "./scheduler.ts";
import { fenceLockOf, storageTablesFor } from "./schema.ts";
import { createPostgresqlSnapshotStore } from "./snapshot-store.ts";

/**
 * The adapter `postgresql(...)` returns: what `bounda.config.ts` holds under `storage` or
 * `readModels`.
 */
export type PostgresqlAdapter = Adapter<"postgresql", PostgresqlOptions>;

export interface PostgresqlFunction {
  (options: PostgresqlOptions): PostgresqlAdapter;
}

interface Shared {
  readonly connection: PostgresqlConnection;
  uses: number;
}

// The adapter over `options`, or, with `reads`, the same database opened only to be read.
const postgresqlAdapter = (options: PostgresqlOptions, reads: boolean): PostgresqlAdapter => {
  const resolved = resolvePostgresqlOptions(options);
  const { schema, tablePrefix } = resolved;
  const tables = storageTablesFor({ prefix: tablePrefix, schema });
  let shared: Shared | null = null;

  const open = (): PostgresqlConnection => {
    shared ??= { connection: connectPostgresql(resolved, { reads }), uses: 0 };
    shared.uses += 1;
    return shared.connection;
  };

  const release = async (): Promise<void> => {
    if (shared === null) return;
    shared.uses -= 1;
    if (shared.uses > 0) return;
    const { connection } = shared;
    shared = null;
    await connection.close();
  };

  /**
   * Opens what `work` builds on a use of the pool, and hands the use back when `work` throws: the
   * stores whose `close` would release it never reach the caller.
   */
  const using = async <T>(work: (pool: PostgresqlPool) => Promise<T>): Promise<T> => {
    const connection = open();
    try {
      return await work(await connection.ready());
    } catch (error) {
      await release().catch(() => undefined);
      throw error;
    }
  };

  const scopes = postgresqlSchemaScopesFor({ schema, tables });
  // A use of the pool for one call, handed back whatever the call does.
  const briefly = async <T>(work: (pool: PostgresqlPool) => Promise<T>): Promise<T> => {
    const connection = open();
    try {
      return await work(await connection.ready());
    } finally {
      await release();
    }
  };
  const versionsOn = (db: PostgresqlDatabase) =>
    readPostgresqlSchemaVersions({ db, prefix: tablePrefix, scopes: Object.values(scopes) });

  // Brings the tables to this version, or, for an adapter that only reads, refuses them otherwise.
  const upToDate = async (
    db: PostgresqlDatabase,
    names: readonly SchemaScopeName[],
  ): Promise<void> => {
    const wanted = names.map((scope) => scopes[scope]);
    if (!reads) {
      await migratePostgresql({ db, schema, prefix: tablePrefix, scopes: wanted });
      return;
    }
    checkSchemasCurrent(
      await readPostgresqlSchemaVersions({ db, prefix: tablePrefix, scopes: wanted }),
    );
  };

  const adapter: PostgresqlAdapter = {
    kind: "bounda-adapter",
    name: "postgresql",
    options,
    ...placementOf(options),
    readOnly: () => postgresqlAdapter(options, true),
    schemaVersions: () => briefly(({ db }) => versionsOn(db)),
    migrate: (names) =>
      briefly(async ({ db }) => {
        await upToDate(db, names);
        return versionsOn(db);
      }),
    createStorage: () =>
      using(async ({ db, sql }) => {
        await upToDate(db, ["storage", "checkpoints"]);
        const storesOver = (
          database: PostgresqlDatabase,
          pending?: PendingEventTypes,
        ): StorageTransaction => ({
          eventStore: createPostgresqlEventStore({
            db: database,
            table: tables.events,
            eventTypes: tables.eventTypes,
            eventMarks: tables.eventMarks,
            lineageNames: tables.lineageNames,
            ...(pending === undefined ? {} : { pending }),
            lockKey: tables.appendLockKey,
            channel: tables.channel,
            personalKeys: tables.personalKeys,
            restrictions: tables.restrictions,
            persons: tables.persons,
          }),
          inboxLedger: createPostgresqlInboxLedger({ db: database, table: tables.inbox }),
          deadLetterStore: createPostgresqlDeadLetterStore({
            db: database,
            table: tables.deadLetters,
            restrictions: tables.restrictions,
          }),
          scheduler: createPostgresqlScheduler({ db: database, table: tables.scheduledCommands }),
          idempotencyStore: createPostgresqlIdempotencyStore({
            db: database,
            table: tables.idempotencyKeys,
            personalKeys: tables.personalKeys,
          }),
          personalKeys: createSqlPersonalKeyStore({
            dialect: postgresqlDialect,
            db: database,
            table: tables.personalKeys,
            persons: tables.persons,
            restrictions: tables.restrictions,
            superseded: tables.supersededKeys,
            categories: tables.personalCategories,
          }),
          persons: createSqlPersonStore({
            dialect: postgresqlDialect,
            db: database,
            table: tables.persons,
            restrictions: tables.restrictions,
          }),
          recipients: createSqlRecipientStore({
            dialect: postgresqlDialect,
            db: database,
            disclosures: tables.disclosures,
            recipients: tables.recipients,
            forgotten: tables.forgottenRecipients,
          }),
          snapshotStore: createPostgresqlSnapshotStore({
            db: database,
            table: tables.snapshots,
            personalKeys: tables.personalKeys,
          }),
          checkpointStore: createSqlCheckpointStore({
            db: database,
            table: tables.checkpoints,
            dialect: postgresqlDialect,
          }),
          subscriberFailures: createSqlSubscriberFailureStore({
            db: database,
            table: tables.subscriberFailures,
            restrictions: tables.restrictions,
            dialect: postgresqlDialect,
          }),
          acceptedDeclaration: createSqlAcceptedDeclarationStore({
            db: database,
            table: tables.acceptedDeclaration,
            dialect: postgresqlDialect,
          }),
        });
        const boundTo = (tx: SqlTransaction): PostgresqlDatabase => ({
          run: tx.run,
          all: tx.all,
          write: (work) => work(tx),
        });
        const fence = createSqlTenantFence({
          table: tables.tenantFence,
          dialect: postgresqlDialect,
          lock: fenceLockOf(tables.checkpointsLockKey),
        });
        const tenancy = createSqlTenancyStore({
          db,
          table: tables.tenancy,
          dialect: postgresqlDialect,
        });
        const fenceStore = fence.store(db);
        const notifier = createPostgresqlEventNotifier({ sql, channel: tables.channel });
        const storageBehind = (guarded: PostgresqlDatabase): Storage => ({
          ...storesOver(guarded),
          notifier,
          indexKeys: createSqlIndexKeyStore({
            db: guarded,
            table: tables.indexKeys,
            dialect: postgresqlDialect,
          }),
          tenancy,
          fence: fenceStore,
          forgotten: () => storageBehind(fence.guard(db, "forgotten")),
          // The fence's lock comes first, then the append lock, before any row the work may lock:
          // two transactions that took two of them in opposite orders would deadlock.
          transact: (work) =>
            guarded.write(async (tx) => {
              await tx.run("SELECT pg_advisory_xact_lock(hashtext($1))", [tables.appendLockKey]);
              const pending = pendingEventTypes();
              const result = await work(storesOver(boundTo(tx), pending));
              await runInOrder(
                tx,
                recordEventTypesStatements({
                  dialect: postgresqlDialect,
                  table: tables.eventTypes,
                  kinds: pending.held(),
                }),
              );
              return result;
            }),
          close: release,
        });
        return storageBehind(fence.guard(db));
      }),
    createReadModel: <Row extends object>({ name, fields, logger }: CreateReadModelArgs) =>
      using(async ({ db, sql }) => {
        return openPostgresqlReadModel<Row>({
          db,
          sql,
          schema,
          tablePrefix,
          checkpoints: tables.checkpoints,
          checkpointsLockKey: tables.checkpointsLockKey,
          tenantFence: tables.tenantFence,
          fenceLock: fenceLockOf(tables.checkpointsLockKey),
          name,
          fields,
          logger,
          reads,
          close: release,
        });
      }),
    rebuildReadModel: <Row extends object>({
      name,
      fields,
      logger,
      progress,
    }: CreateReadModelRebuildArgs) =>
      using(async ({ db, sql }) => {
        return rebuildPostgresqlReadModel<Row>({
          db,
          sql,
          schema,
          tablePrefix,
          checkpoints: tables.checkpoints,
          checkpointsLockKey: tables.checkpointsLockKey,
          tenantFence: tables.tenantFence,
          fenceLock: fenceLockOf(tables.checkpointsLockKey),
          name,
          fields,
          logger,
          close: release,
          progress,
        });
      }),
    dropReadModel: (args) =>
      briefly(({ db }) =>
        dropPostgresqlReadModel({
          ...args,
          db,
          tablePrefix,
          checkpoints: tables.checkpoints,
          checkpointsLockKey: tables.checkpointsLockKey,
          tenantFence: tables.tenantFence,
          fenceLock: fenceLockOf(tables.checkpointsLockKey),
        }),
      ),
    inspect: () =>
      using(async ({ db }) => {
        const names = await db.all(
          `SELECT "table_name" FROM information_schema.tables WHERE "table_schema" = $1 AND "table_type" = 'BASE TABLE' ORDER BY "table_name"`,
          [schema],
        );
        const inspected = [];
        for (const { table_name: name } of names) {
          const table = String(name);
          if (!table.startsWith(tablePrefix)) continue;
          const key = await db.all(
            `SELECT k."column_name" FROM information_schema.table_constraints c JOIN information_schema.key_column_usage k ON k."constraint_schema" = c."constraint_schema" AND k."constraint_name" = c."constraint_name" WHERE c."table_schema" = $1 AND c."table_name" = $2 AND c."constraint_type" = 'PRIMARY KEY' ORDER BY k."ordinal_position"`,
            [schema, table],
          );
          inspected.push(
            await inspectSqlTable({
              db,
              prefix: tablePrefix,
              name: table,
              from: `${quoteName(schema)}.${quoteName(table)}`,
              key: key.map(({ column_name: column }) => String(column)),
            }),
          );
        }
        await release();
        return inspected;
      }),
    createTenantKeyStore: async () => {
      const { db } = open();
      return createSqlTenantKeyStore({
        db,
        table: tables.tenantKeys,
        dialect: postgresqlDialect,
        ensureSchema: () => upToDate(db, ["tenant-keys"]),
        close: release,
        adapter,
      });
    },
    createForgetLedger: async ({ tenant }) => {
      const { db } = open();
      return createSqlForgetLedger({
        db,
        table: tables.forgetLedger,
        dialect: postgresqlDialect,
        tenant,
        lockKey: tables.forgetLedgerLockKey,
        ensureSchema: () => upToDate(db, ["forget-ledger"]),
        close: release,
        adapter,
      });
    },
  };
  return adapter;
};

/**
 * PostgreSQL storage through Postgres.js. Storage and read models opened from the same adapter
 * share one pool, closed when the last of them closes. Every table lives in `schema`, which is
 * created on first use. Opening it throws `ConfigurationError` when the server uses another schema,
 * as behind a connection pooler that ignores the one asked for.
 */
export const postgresql: PostgresqlFunction = (options) => postgresqlAdapter(options, false);

export type { PostgresqlOptions } from "./options.ts";
