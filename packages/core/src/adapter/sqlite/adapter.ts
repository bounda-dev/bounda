import { createEphemeralKeys } from "../../kernel/personal-data/ephemeral-keys.ts";
import { ephemeralToRead } from "../../kernel/personal-data/sources-to-read.ts";
import { createMemoryForgetLedgers, defineMemoryForgetLedger } from "../../memory/forget-ledger.ts";
import type {
  Adapter,
  CreateReadModelArgs,
  CreateReadModelRebuildArgs,
  SchemaScopeName,
  Storage,
  StorageTransaction,
} from "../adapter.ts";
import type { Placement } from "../adapter-definition.ts";
import { createSqlAcceptedDeclarationStore } from "../sql/accepted-declaration-store.ts";
import { createSqlCheckpointStore } from "../sql/checkpoint-store.ts";
import type { SqlDatabase, SqlTransaction } from "../sql/database.ts";
import { sqliteDialect } from "../sql/dialect.ts";
import { createSqlForgetLedger } from "../sql/forget-ledger.ts";
import { quoteIdentifier, storageTableNameFor } from "../sql/identifiers.ts";
import { createSqlIndexKeyStore } from "../sql/index-key-store.ts";
import { inspectSqlTable, quoteName } from "../sql/inspection.ts";
import { readSchemaVersions, schemaMigrationsTableFor } from "../sql/migrations.ts";
import { createSqlPersonStore } from "../sql/person-store.ts";
import { createSqlPersonalKeyStore } from "../sql/personal-key-store.ts";
import { checkSchemasCurrent, readOnlyDatabase } from "../sql/read-only.ts";
import { createSqlRecipientStore } from "../sql/recipient-store.ts";
import { createSqlSubscriberFailureStore } from "../sql/subscriber-failure-store.ts";
import { createSqlTenancyStore } from "../sql/tenancy-store.ts";
import { createSqlTenantFence } from "../sql/tenant-fence.ts";
import { createSqlTenantKeyStore } from "../sql/tenant-key-store.ts";
import type { EncryptedFile, FileEncryption } from "../storage/encrypted-file.ts";
import { createSqliteDeadLetterStore } from "./dead-letter-store.ts";
import { createSqliteEventStore } from "./event-store.ts";
import { createSqliteIdempotencyStore } from "./idempotency-store.ts";
import { createSqliteInboxLedger } from "./inbox-ledger.ts";
import { isMissingSqliteTable, migrateSqlite, sqliteSchemaScopesFor } from "./migrations.ts";
import { dropSqliteReadModel, openSqliteReadModel, rebuildSqliteReadModel } from "./read-model.ts";
import { restoreSqliteCopy, type SqliteCopy } from "./restore-copy.ts";
import { createSqliteScheduler } from "./scheduler.ts";
import { storageTablesFor } from "./schema.ts";
import { createSqliteSnapshotStore } from "./snapshot-store.ts";

/**
 * One handle on a SQLite database: what the stores write through, and what queries receive as
 * `client.raw`. `db.write` must run one write transaction at a time: the read models take that
 * as their lock.
 */
export interface SqliteConnection<Raw = unknown> {
  readonly db: SqlDatabase;
  readonly raw: Raw;
  /**
   * Whether an error is the driver's `SQLITE_BUSY`, so a migration waits for another process's
   * instead of failing. Leave it out when this connection is the database's only writer.
   */
  readonly isBusy?: (error: unknown) => boolean;
}

export interface CreateSqliteAdapterArgs<Name extends string, Options, Raw> {
  readonly name: Name;
  readonly options: Options;
  /**
   * As `AdapterDefinition.location` and `AdapterDefinition.safeguard`.
   */
  readonly placement?: Placement;
  readonly tablePrefix: string;
  /**
   * Hands out the connection, opening it if needed. Called once for the storage and once for
   * every read model or rebuild opened.
   */
  readonly acquire: () => SqliteConnection<Raw>;
  /**
   * Called once for every `acquire`: when what it opened is closed, or as soon as opening it
   * fails.
   */
  readonly release: () => Promise<void>;
  /**
   * Whether the database lives in the process alone, as `:memory:` does: the adapter then brings
   * keys gone with the process too, as `memory()` does.
   */
  readonly ephemeral?: boolean;
  /**
   * Removes everything the database holds, as `Storage.discard`: for an engine whose copies no key
   * of the tenant's opens, as a Durable Object's.
   */
  readonly discard?: () => Promise<void>;
  /**
   * The database's file, as `Adapter.encryptedFile`.
   */
  readonly encryptedFile?: EncryptedFile;
  /**
   * Where the file stands, as `Adapter.fileEncryption`.
   */
  readonly fileEncryption?: FileEncryption;
  /**
   * Opens a copy of the database for reading, what `Adapter.restore` puts back; throws
   * `ConfigurationError` for one that is missing or does not open. The adapter has no `restore`
   * without it.
   */
  readonly openCopy?: (copy: string) => Promise<SqliteCopy>;
  /**
   * Whether the adapter only reads, as `Adapter.readOnly` says: it refuses every write before the
   * connection sees it.
   */
  readonly reads?: boolean;
  /**
   * With `reads`, throws when there is no database to read, for what says where it was looked for.
   */
  readonly refuseMissing?: () => void;
  /**
   * What `Adapter.readOnly` returns, for an engine that can be told to refuse writes too. Left
   * out, it is this adapter over the same connection with `reads`.
   */
  readonly readOnly?: () => Adapter<Name, Options>;
}

export interface CreateSqliteAdapterFunction {
  <Name extends string, Options, Raw = unknown>(
    args: CreateSqliteAdapterArgs<Name, Options, Raw>,
  ): Adapter<Name, Options>;
}

/**
 * A complete adapter over any SQLite: the storage schema and stores, read models and their
 * rebuilds. A host brings only the connection: libSQL for `@bounda-dev/sqlite`, a Durable
 * Object's storage for Cloudflare.
 */
export const createSqliteAdapter: CreateSqliteAdapterFunction = <
  Name extends string,
  Options,
  Raw = unknown,
>(
  args: CreateSqliteAdapterArgs<Name, Options, Raw>,
): Adapter<Name, Options> => {
  const {
    name,
    options,
    placement,
    tablePrefix,
    release,
    ephemeral = false,
    discard,
    encryptedFile,
    fileEncryption,
    openCopy,
    reads = false,
  } = args;
  const acquire = (): SqliteConnection<Raw> => {
    const connection = args.acquire();
    return reads ? { ...connection, db: readOnlyDatabase(connection.db) } : connection;
  };
  /**
   * Opens what `work` builds on an acquired connection, and releases it when `work` throws: the
   * stores whose `close` would release it never reach the caller.
   */
  const using = async <T>(work: (connection: SqliteConnection<Raw>) => Promise<T>): Promise<T> => {
    const connection = acquire();
    try {
      return await work(connection);
    } catch (error) {
      await release().catch(() => undefined);
      throw error;
    }
  };
  const tenantKeysTable = quoteIdentifier(
    storageTableNameFor({ prefix: tablePrefix, table: "tenantKeys" }),
  );
  const scopes = sqliteSchemaScopesFor(tablePrefix);
  const versionsOn = (db: SqlDatabase) =>
    readSchemaVersions({
      db,
      table: schemaMigrationsTableFor(tablePrefix),
      scopes: Object.values(scopes),
      isMissingTable: isMissingSqliteTable,
    });
  // Brings the tables to this version, or, for an adapter that only reads, refuses them otherwise.
  const ready = async (
    {
      db,
      isBusy,
    }: Pick<SqliteConnection<Raw>, "db"> & {
      readonly isBusy: SqliteConnection<Raw>["isBusy"] | undefined;
    },
    names: readonly SchemaScopeName[],
  ): Promise<void> => {
    const wanted = names.map((scope) => scopes[scope]);
    if (!reads) {
      await migrateSqlite({ db, isBusy, prefix: tablePrefix, scopes: wanted });
      return;
    }
    args.refuseMissing?.();
    const held = await versionsOn(db);
    checkSchemasCurrent(held.filter(({ scope }) => wanted.some((one) => one.scope === scope)));
  };
  // A connection for one call, handed back whatever the call does.
  const briefly = async <T>(
    work: (connection: SqliteConnection<Raw>) => Promise<T>,
  ): Promise<T> => {
    const connection = acquire();
    try {
      return await work(connection);
    } finally {
      await release();
    }
  };
  const ephemeralKeys = ephemeral ? createEphemeralKeys() : undefined;
  // As its keys, a database in the process alone keeps its forget ledger there: no backup of it
  // comes back.
  const ephemeralForgetLedger = ephemeral
    ? defineMemoryForgetLedger(createMemoryForgetLedgers(), placement ?? {})
    : undefined;
  // A database in the process alone is this adapter's, whatever another's options say.
  const ownStore = {};
  const brings = {
    ...(ephemeralKeys === undefined ? {} : { ephemeralKeys }),
    ...(ephemeralForgetLedger === undefined ? {} : { ephemeralForgetLedger }),
  };
  return {
    kind: "bounda-adapter",
    name,
    options,
    ...placement,
    readOnly:
      args.readOnly ??
      (() => ({ ...createSqliteAdapter({ ...args, reads: true }), ...ephemeralToRead(brings) })),
    ...brings,
    ...(encryptedFile === undefined ? {} : { encryptedFile }),
    ...(fileEncryption === undefined ? {} : { fileEncryption }),
    ...(openCopy === undefined
      ? {}
      : {
          restore: async ({ copy }) => {
            const opened = await openCopy(copy);
            try {
              await briefly(({ db }) =>
                restoreSqliteCopy({
                  copy: opened.db,
                  live: db,
                  prefix: tablePrefix,
                  scopes: Object.values(scopes),
                }),
              );
            } finally {
              await opened.close();
            }
          },
        }),
    schemaVersions: () => briefly(({ db }) => versionsOn(db)),
    migrate: (names) =>
      briefly(async ({ db, isBusy }) => {
        await ready({ db, isBusy }, names);
        return versionsOn(db);
      }),
    createStorage: () =>
      using(async ({ db, isBusy }) => {
        const tables = storageTablesFor(tablePrefix);
        await ready({ db, isBusy }, ["storage", "checkpoints"]);
        const storesOver = (database: SqlDatabase): StorageTransaction => ({
          eventStore: createSqliteEventStore({
            db: database,
            table: tables.events,
            eventTypes: tables.eventTypes,
            eventMarks: tables.eventMarks,
            lineageNames: tables.lineageNames,
            personalKeys: tables.personalKeys,
            restrictions: tables.restrictions,
          }),
          inboxLedger: createSqliteInboxLedger({ db: database, table: tables.inbox }),
          deadLetterStore: createSqliteDeadLetterStore({
            db: database,
            table: tables.deadLetters,
            personRows: tables.personRows,
            restrictions: tables.restrictions,
          }),
          scheduler: createSqliteScheduler({
            db: database,
            table: tables.scheduledCommands,
            personRows: tables.personRows,
          }),
          idempotencyStore: createSqliteIdempotencyStore({
            db: database,
            table: tables.idempotencyKeys,
            personalKeys: tables.personalKeys,
            personRows: tables.personRows,
          }),
          personalKeys: createSqlPersonalKeyStore({
            db: database,
            table: tables.personalKeys,
            persons: tables.persons,
            restrictions: tables.restrictions,
            superseded: tables.supersededKeys,
            categories: tables.personalCategories,
            dialect: sqliteDialect,
          }),
          persons: createSqlPersonStore({
            db: database,
            table: tables.persons,
            restrictions: tables.restrictions,
            dialect: sqliteDialect,
          }),
          recipients: createSqlRecipientStore({
            db: database,
            disclosures: tables.disclosures,
            recipients: tables.recipients,
            forgotten: tables.forgottenRecipients,
            dialect: sqliteDialect,
          }),
          snapshotStore: createSqliteSnapshotStore({
            db: database,
            table: tables.snapshots,
            personalKeys: tables.personalKeys,
            personRows: tables.personRows,
          }),
          checkpointStore: createSqlCheckpointStore({
            db: database,
            table: tables.checkpoints,
            dialect: sqliteDialect,
          }),
          subscriberFailures: createSqlSubscriberFailureStore({
            db: database,
            table: tables.subscriberFailures,
            restrictions: tables.restrictions,
            dialect: sqliteDialect,
          }),
          acceptedDeclaration: createSqlAcceptedDeclarationStore({
            db: database,
            table: tables.acceptedDeclaration,
            dialect: sqliteDialect,
          }),
        });
        // The stores over an open transaction: their statements join it, and a `write` of their own
        // runs inside it instead of opening another, which SQLite would refuse.
        const boundTo = (tx: SqlTransaction): SqlDatabase => ({
          run: tx.run,
          all: tx.all,
          write: (work) => work(tx),
        });
        const fence = createSqlTenantFence({ table: tables.tenantFence, dialect: sqliteDialect });
        const tenancy = createSqlTenancyStore({
          db,
          table: tables.tenancy,
          dialect: sqliteDialect,
        });
        const fenceStore = fence.store(db);
        const storageBehind = (guarded: SqlDatabase): Storage => ({
          ...storesOver(guarded),
          indexKeys: createSqlIndexKeyStore({
            db: guarded,
            table: tables.indexKeys,
            dialect: sqliteDialect,
          }),
          tenancy,
          fence: fenceStore,
          forgotten: () => storageBehind(fence.guard(db, "forgotten")),
          ...(discard === undefined ? {} : { discard }),
          transact: (work) => guarded.write((tx) => work(storesOver(boundTo(tx)))),
          close: release,
        });
        return storageBehind(fence.guard(db));
      }),
    createReadModel: <Row extends object>({
      name: readModel,
      fields,
      logger,
    }: CreateReadModelArgs) =>
      using(({ db, raw, isBusy }) =>
        openSqliteReadModel<Row, Raw>({
          db,
          raw,
          isBusy,
          tablePrefix,
          checkpoints: storageTablesFor(tablePrefix).checkpoints,
          name: readModel,
          fields,
          logger,
          reads,
          close: release,
        }),
      ),
    rebuildReadModel: <Row extends object>({
      name: readModel,
      fields,
      logger,
      progress,
    }: CreateReadModelRebuildArgs) =>
      using(({ db, raw, isBusy }) =>
        rebuildSqliteReadModel<Row, Raw>({
          db,
          raw,
          isBusy,
          tablePrefix,
          checkpoints: storageTablesFor(tablePrefix).checkpoints,
          name: readModel,
          fields,
          logger,
          close: release,
          progress,
        }),
      ),
    dropReadModel: (args) =>
      briefly(({ db }) =>
        dropSqliteReadModel({
          ...args,
          db,
          tablePrefix,
          checkpoints: storageTablesFor(tablePrefix).checkpoints,
        }),
      ),
    inspect: async () => {
      const { db } = acquire();
      try {
        const names = await db.all(
          `SELECT "name" FROM sqlite_master WHERE "type" = 'table' ORDER BY "name"`,
          [],
        );
        const inspected = [];
        for (const { name } of names) {
          const table = String(name);
          if (!table.startsWith(tablePrefix)) continue;
          const columns = await db.all(`PRAGMA table_info(${quoteName(table)})`, []);
          const key = columns
            .filter(({ pk }) => Number(pk) > 0)
            .sort((a, b) => Number(a.pk) - Number(b.pk))
            .map(({ name: column }) => String(column));
          inspected.push(
            await inspectSqlTable({
              db,
              prefix: tablePrefix,
              name: table,
              from: quoteName(table),
              key,
            }),
          );
        }
        return inspected;
      } finally {
        await release();
      }
    },
    createTenantKeyStore: async () => {
      const { db, isBusy } = acquire();
      return createSqlTenantKeyStore({
        db,
        table: tenantKeysTable,
        dialect: sqliteDialect,
        ensureSchema: () => ready({ db, isBusy }, ["tenant-keys"]),
        close: release,
        ...(ephemeral ? { storeId: ownStore } : { adapter: { name, options } }),
      });
    },
    createForgetLedger: async ({ tenant }) => {
      const table = quoteIdentifier(
        storageTableNameFor({ prefix: tablePrefix, table: "forgetLedger" }),
      );
      const { db, isBusy } = acquire();
      return createSqlForgetLedger({
        db,
        table,
        dialect: sqliteDialect,
        tenant,
        ensureSchema: () => ready({ db, isBusy }, ["forget-ledger"]),
        close: release,
        adapter: { name, options },
      });
    },
  };
};
