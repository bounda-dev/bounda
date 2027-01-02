import { ConfigurationError, RebuildSupersededError } from "../../contracts/errors.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { FieldsRecord } from "../../modules/view.ts";
import type {
  DropReadModelArgs,
  ReadModelRebuild,
  ReadModelStorage,
  ReadModelTransaction,
} from "../index.ts";
import { rebuildFencing } from "../rebuild-fencing.ts";
import { withBatchedTable } from "../sql/batched-table.ts";
import { createSqlCheckpointStore } from "../sql/checkpoint-store.ts";
import {
  runInOrder,
  type SqlDatabase,
  type SqlTransaction,
  withBatchedWrites,
} from "../sql/database.ts";
import { sqliteDialect } from "../sql/dialect.ts";
import {
  columnsOf,
  createSqlReadClient,
  createSqlTable,
  createTableStatements,
  dropReadModelStatements,
  dropShadowTableStatements,
  type ExistingColumn,
  emptyReadModelStatements,
  evolveTableStatements,
  lacksSources,
  quoteIdentifier,
  quoteName,
  rebuildTablesFor,
  sameColumns,
  shadowTableStatements,
  swapTableStatements,
  tableNameFor,
} from "../sql/index.ts";
import { readSchemaVersions, schemaMigrationsTableFor } from "../sql/migrations.ts";
import { readModelToRead, rowsAsDeclared } from "../sql/read-only.ts";
import {
  createSqlRestrictedPersonsStore,
  createSqlRestrictedReads,
} from "../sql/restricted-persons.ts";
import type { SqlExecutor } from "../sql/sql-table.ts";
import { createSqlTenantFence } from "../sql/tenant-fence.ts";
import { selectUnsettled } from "../sql/unsettled.ts";
import { unsourcedMark } from "../unsourced-rows.ts";
import { isMissingSqliteTable, migrateSqlite, sqliteCheckpointsScope } from "./migrations.ts";
import { storageTablesFor } from "./schema.ts";

/**
 * The table's columns with what its indexes say of them; none when the table does not exist.
 */
const existingColumns = async (
  db: SqlExecutor,
  table: string,
): Promise<readonly ExistingColumn[]> => {
  const quoted = quoteIdentifier(table);
  const columns = await db.all(`PRAGMA table_info(${quoted})`, []);
  if (columns.length === 0) return [];
  const unique = new Set<string>();
  const indexed = new Set<string>();
  for (const index of await db.all(`PRAGMA index_list(${quoted})`, [])) {
    const parts = await db.all(`PRAGMA index_info(${quoteName(String(index.name))})`, []);
    const first = parts.find((part) => Number(part.seqno) === 0);
    if (first === undefined) continue;
    indexed.add(String(first.name));
    if (parts.length === 1 && Number(index.unique) === 1) unique.add(String(first.name));
  }
  return columns.map((column) => {
    const name = String(column.name);
    const primaryKey = Number(column.pk) > 0;
    return {
      name,
      sqlType: String(column.type),
      // SQLite does not report it, and Bounda never names one there.
      collation: null,
      primaryKey,
      unique: unique.has(name) && !primaryKey,
      indexed: indexed.has(name),
    };
  });
};

export interface OpenSqliteReadModelArgs<Raw = unknown> {
  readonly db: SqlDatabase;
  readonly raw: Raw;
  readonly isBusy?: ((error: unknown) => boolean) | undefined;
  readonly tablePrefix: string;
  // Already quoted.
  readonly checkpoints: string;
  readonly name: string;
  readonly fields: FieldsRecord;
  readonly logger: Logger;
  // Whether the table is opened as it is, only to be read.
  readonly reads?: boolean;
  readonly close: () => Promise<void>;
}

export interface OpenSqliteReadModelFunction {
  <Row extends object, Raw = unknown>(
    args: OpenSqliteReadModelArgs<Raw>,
  ): Promise<ReadModelStorage<Row, Raw>>;
}

export const openSqliteReadModel: OpenSqliteReadModelFunction = async <
  Row extends object,
  Raw = unknown,
>({
  db: given,
  raw,
  isBusy,
  tablePrefix,
  checkpoints,
  name,
  fields,
  logger,
  reads = false,
  close,
}: OpenSqliteReadModelArgs<Raw>): Promise<ReadModelStorage<Row, Raw>> => {
  const table = tableNameFor({ prefix: tablePrefix, readModel: name });
  const { restrictedPersons, restrictedPositions, tenantFence } = storageTablesFor(tablePrefix);
  const columns = columnsOf({ readModel: name, fields, dialect: sqliteDialect });
  const fence = createSqlTenantFence({ table: tenantFence, dialect: sqliteDialect });
  const plan = async (executor: SqlExecutor) => {
    const existing = await existingColumns(executor, table);
    return {
      existing,
      statements:
        existing.length === 0
          ? createTableStatements({ table, columns })
          : evolveTableStatements({ readModel: name, table, columns, existing }),
    };
  };
  const scope = sqliteCheckpointsScope({
    checkpoints,
    restrictedPersons,
    restrictedPositions,
    tenantFence,
  });
  if (!reads) await migrateSqlite({ db: given, isBusy, prefix: tablePrefix, scopes: [scope] });
  const db = reads
    ? readModelToRead(
        given,
        await readSchemaVersions({
          db: given,
          table: schemaMigrationsTableFor(tablePrefix),
          scopes: [scope],
          isMissingTable: isMissingSqliteTable,
        }),
      )
    : given;
  const guarded = fence.guard(db);
  // A change runs in a write transaction that reads the table again, so another process changing
  // it at the same time is waited for, not undone or repeated.
  if (!reads && (await plan(db)).statements.length > 0) {
    await db.write(async (tx) => {
      const { existing, statements } = await plan(tx);
      await runInOrder(
        tx,
        statements.map((sql) => ({ sql, params: [] })),
      );
      if (lacksSources({ columns, existing })) {
        await createSqlCheckpointStore({
          dialect: sqliteDialect,
          db: tx,
          table: checkpoints,
        }).set(unsourcedMark(name), 1);
      }
      if (existing.length > 0 && statements.length > 0) {
        logger.info("read model table evolved", {
          readModel: name,
          table,
          added: statements.length,
        });
      }
    });
  }
  // Its rows, which an adapter that only reads refuses while the table is not as `fields` declare.
  const rows = reads
    ? rowsAsDeclared({ readModel: name, db, statements: async () => (await plan(db)).statements })
    : guarded;
  return {
    table: createSqlTable<Row>({
      readModel: name,
      table,
      fields,
      dialect: sqliteDialect,
      executor: rows,
    }),
    // Reads alone, as a query's raw SQL is: no fence to check, whatever the statement starts with.
    client: createSqlReadClient<Row, Raw>({
      readModel: name,
      fields,
      dialect: sqliteDialect,
      executor: db,
      raw,
    }),
    restricted: createSqlRestrictedReads<Row>({
      readModel: name,
      table,
      fields,
      dialect: sqliteDialect,
      executor: rows,
      restrictedPersons,
    }),
    checkpointStore: createSqlCheckpointStore({
      dialect: sqliteDialect,
      db: guarded,
      table: checkpoints,
    }),
    fence: fence.store(db),
    // SQLite has a single writer, so holding the write transaction is the lock and `wait` changes
    // nothing.
    transact: ({ work, forgotten = false }) =>
      (forgotten ? fence.guard(db, "forgotten") : guarded).write(async (tx) => ({
        acquired: true,
        value: await work({
          table: createSqlTable<Row>({
            readModel: name,
            table,
            fields,
            dialect: sqliteDialect,
            executor: tx,
          }),
          client: createSqlReadClient<Row, unknown>({
            readModel: name,
            fields,
            dialect: sqliteDialect,
            executor: tx,
            raw: tx.raw,
          }),
          checkpointStore: createSqlCheckpointStore({
            dialect: sqliteDialect,
            db: tx,
            table: checkpoints,
          }),
          restrictedPersons: createSqlRestrictedPersonsStore({
            db: tx,
            table: restrictedPersons,
            positions: restrictedPositions,
            dialect: sqliteDialect,
          }),
          unsettled: (args) =>
            selectUnsettled({
              ...args,
              readModel: name,
              table,
              fields,
              dialect: sqliteDialect,
              executor: tx,
            }) as Promise<readonly Row[]>,
        }),
      })),
    close,
  };
};

export interface RebuildSqliteReadModelArgs<Raw = unknown> extends OpenSqliteReadModelArgs<Raw> {
  /**
   * The checkpoint the rebuild keeps its position under.
   */
  readonly progress: string;
}

export interface RebuildSqliteReadModelFunction {
  <Row extends object, Raw = unknown>(
    args: RebuildSqliteReadModelArgs<Raw>,
  ): Promise<ReadModelRebuild<Row, Raw>>;
}

const tableExists = async (db: SqlExecutor, table: string): Promise<boolean> =>
  (await db.all(`PRAGMA table_info(${quoteIdentifier(table)})`, [])).length > 0;

// Opening and every later step are each one write transaction; SQLite's single writer is the lock.
export const rebuildSqliteReadModel: RebuildSqliteReadModelFunction = async <
  Row extends object,
  Raw = unknown,
>({
  db: unguarded,
  raw,
  isBusy,
  tablePrefix,
  checkpoints,
  progress,
  name,
  fields,
  logger,
  close,
}: RebuildSqliteReadModelArgs<Raw>): Promise<ReadModelRebuild<Row, Raw>> => {
  const table = tableNameFor({ prefix: tablePrefix, readModel: name });
  const { restrictedPersons, restrictedPositions, tenantFence } = storageTablesFor(tablePrefix);
  // Every step of a rebuild writes the read model's rows, the shadow's included.
  const db = createSqlTenantFence({ table: tenantFence, dialect: sqliteDialect }).guard(unguarded);
  const { shadow } = rebuildTablesFor(table);
  const columns = columnsOf({ readModel: name, fields, dialect: sqliteDialect });
  const fencing = rebuildFencing(name);
  const checkpointsIn = (executor: SqlExecutor) =>
    createSqlCheckpointStore({ dialect: sqliteDialect, db: executor, table: checkpoints });
  await migrateSqlite({
    db: unguarded,
    isBusy,
    prefix: tablePrefix,
    scopes: [
      sqliteCheckpointsScope({ checkpoints, restrictedPersons, restrictedPositions, tenantFence }),
    ],
  });
  const opened = await db.write((tx) =>
    withBatchedWrites(tx, async (tx) => {
      const store = checkpointsIn(tx);
      const rows = await store.list();
      const positionOf = (subscriber: string): number =>
        rows.find((row) => row.subscriber === subscriber)?.position ?? 0;
      const generation = positionOf(fencing.generation) + 1;
      const saved = positionOf(progress);
      // A shadow of other columns is one an older version left, or code from before a field changed.
      const held = saved > 0 ? await existingColumns(tx, shadow) : [];
      const resumed = saved > 0 && sameColumns({ columns, existing: held });
      await store.set(fencing.generation, generation);
      if (!resumed) {
        await runInOrder(
          tx,
          shadowTableStatements({ table, columns }).map((sql) => ({ sql, params: [] })),
        );
        for (const { subscriber } of rows) {
          if (subscriber.startsWith(fencing.progress)) await store.remove(subscriber);
        }
        await store.set(progress, 0);
      }
      return { generation, resumed, position: resumed ? saved : 0 };
    }),
  );
  logger.info(opened.resumed ? "read model rebuild resumed" : "read model rebuild started", {
    readModel: name,
    table,
    shadow,
  });
  const current = async (executor: SqlExecutor): Promise<boolean> =>
    (await checkpointsIn(executor).get(fencing.generation)) === opened.generation;
  const fenced = async (executor: SqlExecutor): Promise<void> => {
    if (!(await current(executor))) throw new RebuildSupersededError(name);
  };
  const shadowTable = (executor: SqlExecutor) =>
    createSqlTable<Row>({
      readModel: name,
      table: shadow,
      fields,
      dialect: sqliteDialect,
      executor,
    });
  // The first of commit, abort and pause to run releases the connection, even when it fails.
  let ended = false;
  const end = async (): Promise<void> => {
    if (ended) return;
    ended = true;
    await close();
  };
  return {
    resumed: opened.resumed,
    position: opened.position,
    table: shadowTable(db),
    client: createSqlReadClient<Row, Raw>({
      readModel: name,
      fields,
      dialect: sqliteDialect,
      executor: db,
      raw,
    }),
    checkpointStore: checkpointsIn(db),
    transact: <T>(work: (transaction: ReadModelTransaction<Row>) => Promise<T>) =>
      db.write(async (tx) => {
        await fenced(tx);
        return withBatchedTable<Row, T>(
          { readModel: name, table: shadow, fields, dialect: sqliteDialect, tx },
          ({ table: batched, client, executor }) =>
            work({
              table: batched,
              client,
              checkpointStore: checkpointsIn(tx),
              restrictedPersons: createSqlRestrictedPersonsStore({
                db: tx,
                table: restrictedPersons,
                positions: restrictedPositions,
                dialect: sqliteDialect,
              }),
              unsettled: (args) =>
                selectUnsettled({
                  ...args,
                  readModel: name,
                  table: shadow,
                  fields,
                  dialect: sqliteDialect,
                  executor,
                }) as Promise<readonly Row[]>,
            }),
        );
      }),
    commit: async ({ subscriber, position, marks = {} }) => {
      try {
        await db.write((tx) =>
          withBatchedWrites(tx, async (tx) => {
            await fenced(tx);
            const live = await tableExists(tx, table);
            await runInOrder(
              tx,
              swapTableStatements({ table, columns, live }).map((sql) => ({ sql, params: [] })),
            );
            const store = checkpointsIn(tx);
            await store.set(subscriber, position);
            for (const [mark, value] of Object.entries(marks)) await store.set(mark, value);
            await store.remove(progress);
          }),
        );
        logger.info("read model rebuild committed", { readModel: name, table });
      } finally {
        await end();
      }
    },
    abort: async () => {
      try {
        const aborted = await db.write((tx) =>
          withBatchedWrites(tx, async (tx) => {
            if (!(await current(tx))) return false;
            await runInOrder(
              tx,
              dropShadowTableStatements(table).map((sql) => ({ sql, params: [] })),
            );
            await checkpointsIn(tx).remove(progress);
            return true;
          }),
        );
        logger.info(aborted ? "read model rebuild aborted" : "read model rebuild superseded", {
          readModel: name,
          table,
        });
      } finally {
        await end();
      }
    },
    pause: async () => {
      logger.info("read model rebuild paused", { readModel: name, table });
      await end();
    },
  };
};

export interface DropSqliteReadModelArgs extends DropReadModelArgs {
  readonly db: SqlDatabase;
  readonly tablePrefix: string;
  // Already quoted.
  readonly checkpoints: string;
}

export interface DropSqliteReadModelFunction {
  (args: DropSqliteReadModelArgs): Promise<boolean>;
}

// What of the app's own names the table. SQLite drops one under a view or a trigger, and from then
// on refuses to rename any table of the database, every rebuild's swap: such a table is emptied
// instead. One under a foreign key is left, since either would delete or blank the app's rows.
const heldBy = async (tx: SqlTransaction, table: string): Promise<"key" | "view" | null> => {
  const others = await tx.all(
    "SELECT type, sql FROM sqlite_master WHERE tbl_name <> ? AND instr(lower(sql), ?) > 0",
    [table, table],
  );
  const references = new RegExp(`\\breferences\\s+["'\`[]?${table}(?!\\w)`, "i");
  const named = new RegExp(`(?<!\\w)${table}(?!\\w)`, "i");
  if (others.some(({ type, sql }) => type === "table" && references.test(String(sql))))
    return "key";
  const read = others.some(
    ({ type, sql }) => (type === "view" || type === "trigger") && named.test(String(sql)),
  );
  return read ? "view" : null;
};

// The write transaction is every lock.
export const dropSqliteReadModel: DropSqliteReadModelFunction = ({
  db,
  tablePrefix,
  checkpoints,
  name,
  forgotten = false,
  decide,
}) => {
  const { tenantFence } = storageTablesFor(tablePrefix);
  const fence = createSqlTenantFence({ table: tenantFence, dialect: sqliteDialect });
  return fence.guard(db, forgotten ? "forgotten" : undefined).write(async (tx) => {
    const store = createSqlCheckpointStore({ dialect: sqliteDialect, db: tx, table: checkpoints });
    if (!(await decide(store))) return false;
    const table = tableNameFor({ prefix: tablePrefix, readModel: name });
    const held = await heldBy(tx, table);
    if (held === "key") {
      throw new ConfigurationError(
        `Table "${table}" is of a read model the app no longer declares, and a foreign key of another table references it; drop that key, or the table, by hand`,
      );
    }
    const statements =
      held === "view" ? emptyReadModelStatements(table) : dropReadModelStatements(table);
    await runInOrder(
      tx,
      statements.map((sql) => ({ sql, params: [] })),
    );
    return true;
  });
};
