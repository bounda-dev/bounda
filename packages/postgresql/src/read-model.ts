import { type FieldsRecord, type Logger, RebuildSupersededError } from "@bounda-dev/core";
import {
  type DropReadModelArgs,
  type ReadModelRebuild,
  type ReadModelStorage,
  type ReadModelTransaction,
  rebuildFencing,
  unsourcedMark,
} from "@bounda-dev/core/adapter";
import {
  columnsOf,
  createSqlCheckpointStore,
  createSqlReadClient,
  createSqlRestrictedPersonsStore,
  createSqlRestrictedReads,
  createSqlTable,
  createSqlTenantFence,
  createTableStatements,
  dropReadModelStatements,
  dropShadowTableStatements,
  type ExistingColumn,
  emptyReadModelStatements,
  evolveTableStatements,
  lacksSources,
  postgresqlDialect,
  quoteIdentifier,
  readModelToRead,
  rebuildTablesFor,
  rowsAsDeclared,
  runInOrder,
  type SqlExecutor,
  sameColumns,
  selectUnsettled,
  shadowTableStatements,
  storageTableNameFor,
  swapTableStatements,
  tableNameFor,
  withBatchedTable,
  withBatchedWrites,
} from "@bounda-dev/core/adapter/sql";
import type { Sql } from "postgres";
import type { PostgresqlDatabase } from "./database.ts";
import {
  migratePostgresql,
  postgresqlCheckpointsScope,
  readPostgresqlSchemaVersions,
} from "./migrations.ts";
import { inSchema } from "./schema.ts";

const restrictedPersonsTableOf = (prefix: string): string =>
  quoteIdentifier(storageTableNameFor({ prefix, table: "restrictedPersons" }));

const restrictedPositionsTableOf = (prefix: string): string =>
  quoteIdentifier(storageTableNameFor({ prefix, table: "restrictedPositions" }));

/**
 * The table's columns with what its indexes say of them; none when the table does not exist.
 */
const existingColumns = async (
  db: SqlExecutor,
  schema: string,
  table: string,
): Promise<readonly ExistingColumn[]> => {
  const columns = await db.all(
    `SELECT "column_name", "data_type", "collation_name" FROM information_schema.columns WHERE "table_schema" = $1 AND "table_name" = $2 ORDER BY "ordinal_position"`,
    [schema, table],
  );
  if (columns.length === 0) return [];
  const indexes = await db.all(
    `SELECT a.attname AS "column", i.indisprimary AS "primary", i.indisunique AND i.indnatts = 1 AS "unique"
     FROM pg_index i
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = i.indkey[0]
     WHERE n.nspname = $1 AND c.relname = $2`,
    [schema, table],
  );
  const facts = (name: string, fact: "primary" | "unique"): boolean =>
    indexes.some((index) => index.column === name && index[fact] === true);
  return columns.map((column) => {
    const name = String(column.column_name);
    const primaryKey = facts(name, "primary");
    return {
      name,
      sqlType: String(column.data_type),
      collation: column.collation_name === null ? null : String(column.collation_name),
      primaryKey,
      unique: facts(name, "unique") && !primaryKey,
      indexed: indexes.some((index) => index.column === name),
    };
  });
};

export interface OpenPostgresqlReadModelArgs {
  readonly db: PostgresqlDatabase;
  readonly sql: Sql;
  readonly schema: string;
  readonly tablePrefix: string;
  /**
   * The quoted name of the checkpoints table the read model's projections advance in.
   */
  readonly checkpoints: string;
  /**
   * The first key of the advisory locks taken on the checkpoints table, qualified by its schema.
   */
  readonly checkpointsLockKey: string;
  // The quoted name of the fence's table, beside the checkpoints.
  readonly tenantFence: string;
  readonly fenceLock: readonly [string, string];
  readonly name: string;
  readonly fields: FieldsRecord;
  readonly logger: Logger;
  // Whether the table is opened as it is, only to be read.
  readonly reads?: boolean;
  readonly close: () => Promise<void>;
}

export interface OpenPostgresqlReadModelFunction {
  <Row extends object>(args: OpenPostgresqlReadModelArgs): Promise<ReadModelStorage<Row, Sql>>;
}

/**
 * The checkpoints table is migrated too, so a read model in a database of its own keeps its
 * projections' checkpoints there.
 *
 * `transact` locks on two keys, the checkpoints table's and the subscriber: two-key advisory locks
 * never collide with the one-key lock appends take, and a transaction-scoped lock goes with its
 * transaction however it ends, so a crashed process never leaves it behind.
 */
export const openPostgresqlReadModel: OpenPostgresqlReadModelFunction = async <Row extends object>({
  db: given,
  sql,
  schema,
  tablePrefix,
  checkpoints,
  checkpointsLockKey,
  tenantFence,
  fenceLock,
  name,
  fields,
  logger,
  reads = false,
  close,
}: OpenPostgresqlReadModelArgs): Promise<ReadModelStorage<Row, Sql>> => {
  const table = tableNameFor({ prefix: tablePrefix, readModel: name });
  const fence = createSqlTenantFence({
    table: tenantFence,
    dialect: postgresqlDialect,
    lock: fenceLock,
  });
  const restrictedPersons = restrictedPersonsTableOf(tablePrefix);
  const restrictedPositions = restrictedPositionsTableOf(tablePrefix);
  const columns = columnsOf({ readModel: name, fields, dialect: postgresqlDialect });
  const plan = async (executor: SqlExecutor) => {
    const existing = await existingColumns(executor, schema, table);
    return {
      existing,
      statements:
        existing.length === 0
          ? createTableStatements({ table, columns })
          : evolveTableStatements({ readModel: name, table, columns, existing }),
    };
  };
  const scopes = [
    postgresqlCheckpointsScope({
      checkpoints,
      restrictedPersons,
      restrictedPositions,
      tenantFence,
    }),
  ];
  if (!reads) await migratePostgresql({ db: given, schema, prefix: tablePrefix, scopes });
  const db = reads
    ? readModelToRead(
        given,
        await readPostgresqlSchemaVersions({ db: given, prefix: tablePrefix, scopes }),
      )
    : given;
  const guarded = fence.guard(db);
  if (!reads && (await plan(db)).statements.length > 0) {
    await inSchema({
      db,
      schema,
      work: async (tx) => {
        const { existing, statements } = await plan(tx);
        await runInOrder(
          tx,
          statements.map((sql) => ({ sql, params: [] })),
        );
        if (lacksSources({ columns, existing })) {
          await createSqlCheckpointStore({
            dialect: postgresqlDialect,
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
      },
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
      dialect: postgresqlDialect,
      executor: rows,
    }),
    // Reads alone, as a query's raw SQL is: no fence to check, whatever the statement starts with.
    client: createSqlReadClient<Row, Sql>({
      readModel: name,
      fields,
      dialect: postgresqlDialect,
      executor: db,
      raw: sql,
    }),
    restricted: createSqlRestrictedReads<Row>({
      readModel: name,
      table,
      fields,
      dialect: postgresqlDialect,
      executor: rows,
      restrictedPersons,
    }),
    checkpointStore: createSqlCheckpointStore({
      dialect: postgresqlDialect,
      db: guarded,
      table: checkpoints,
    }),
    fence: fence.store(db),
    transact: ({ subscriber, wait, work, forgotten = false }) =>
      (forgotten ? fence.guard(db, "forgotten") : guarded).write(async (tx) => {
        const keys = [checkpointsLockKey, subscriber];
        if (wait) {
          await tx.run("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", keys);
        } else {
          const [lock] = await tx.all(
            `SELECT pg_try_advisory_xact_lock(hashtext($1), hashtext($2)) AS "acquired"`,
            keys,
          );
          if (lock?.acquired !== true) return { acquired: false };
        }
        return {
          acquired: true,
          value: await work({
            table: createSqlTable<Row>({
              readModel: name,
              table,
              fields,
              dialect: postgresqlDialect,
              executor: tx,
            }),
            client: createSqlReadClient<Row, unknown>({
              readModel: name,
              fields,
              dialect: postgresqlDialect,
              executor: tx,
              raw: tx.raw,
            }),
            checkpointStore: createSqlCheckpointStore({
              dialect: postgresqlDialect,
              db: tx,
              table: checkpoints,
            }),
            restrictedPersons: createSqlRestrictedPersonsStore({
              db: tx,
              table: restrictedPersons,
              positions: restrictedPositions,
              dialect: postgresqlDialect,
            }),
            unsettled: (args) =>
              selectUnsettled({
                ...args,
                readModel: name,
                table,
                fields,
                dialect: postgresqlDialect,
                executor: tx,
              }) as Promise<readonly Row[]>,
          }),
        };
      }),
    close,
  };
};

export interface RebuildPostgresqlReadModelArgs extends OpenPostgresqlReadModelArgs {
  /**
   * The checkpoint the rebuild keeps its position under.
   */
  readonly progress: string;
}

export interface RebuildPostgresqlReadModelFunction {
  <Row extends object>(args: RebuildPostgresqlReadModelArgs): Promise<ReadModelRebuild<Row, Sql>>;
}

const tableExists = async (db: SqlExecutor, schema: string, table: string): Promise<boolean> =>
  (
    await db.all(
      `SELECT 1 FROM information_schema.tables WHERE "table_schema" = $1 AND "table_name" = $2`,
      [schema, table],
    )
  ).length > 0;

/**
 * Opening claims the next rebuild generation under the rebuild's advisory lock (see
 * `rebuildFencing`); every later step takes the same lock and goes ahead only while that
 * generation is still the latest. `commit` takes the projections' lock before the rebuild's, the
 * one `transact` on the live read model holds, so the swap waits for a projection batch in flight.
 * `commit`, `abort` and `pause` each give up the rebuild's hold on the pool.
 */
export const rebuildPostgresqlReadModel: RebuildPostgresqlReadModelFunction = async <
  Row extends object,
>({
  db: unguarded,
  sql,
  schema,
  tablePrefix,
  checkpoints,
  checkpointsLockKey,
  tenantFence,
  fenceLock,
  progress,
  name,
  fields,
  logger,
  close,
}: RebuildPostgresqlReadModelArgs): Promise<ReadModelRebuild<Row, Sql>> => {
  // Every step of a rebuild writes the read model's rows, the shadow's included.
  const db = createSqlTenantFence({
    table: tenantFence,
    dialect: postgresqlDialect,
    lock: fenceLock,
  }).guard(unguarded);
  const table = tableNameFor({ prefix: tablePrefix, readModel: name });
  const restrictedPersons = restrictedPersonsTableOf(tablePrefix);
  const restrictedPositions = restrictedPositionsTableOf(tablePrefix);
  const { shadow } = rebuildTablesFor(table);
  const columns = columnsOf({ readModel: name, fields, dialect: postgresqlDialect });
  const fencing = rebuildFencing(name);
  const checkpointsIn = (executor: SqlExecutor) =>
    createSqlCheckpointStore({ dialect: postgresqlDialect, db: executor, table: checkpoints });
  const lock = (executor: SqlExecutor, key: string) =>
    executor.run("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
      checkpointsLockKey,
      key,
    ]);
  await migratePostgresql({
    db: unguarded,
    schema,
    prefix: tablePrefix,
    scopes: [
      postgresqlCheckpointsScope({
        checkpoints,
        restrictedPersons,
        restrictedPositions,
        tenantFence,
      }),
    ],
  });
  const opened = await db.write((tx) =>
    withBatchedWrites(tx, async (tx) => {
      await lock(tx, fencing.lock);
      const store = checkpointsIn(tx);
      const rows = await store.list();
      const positionOf = (subscriber: string): number =>
        rows.find((row) => row.subscriber === subscriber)?.position ?? 0;
      const generation = positionOf(fencing.generation) + 1;
      const saved = positionOf(progress);
      // A shadow of other columns is one an older version left, or code from before a field changed.
      const held = saved > 0 ? await existingColumns(tx, schema, shadow) : [];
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
  const current = async (executor: SqlExecutor): Promise<boolean> => {
    await lock(executor, fencing.lock);
    return (await checkpointsIn(executor).get(fencing.generation)) === opened.generation;
  };
  const fenced = async (executor: SqlExecutor): Promise<void> => {
    if (!(await current(executor))) throw new RebuildSupersededError(name);
  };
  const shadowTable = (executor: SqlExecutor) =>
    createSqlTable<Row>({
      readModel: name,
      table: shadow,
      fields,
      dialect: postgresqlDialect,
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
    client: createSqlReadClient<Row, Sql>({
      readModel: name,
      fields,
      dialect: postgresqlDialect,
      executor: db,
      raw: sql,
    }),
    checkpointStore: checkpointsIn(db),
    transact: <T>(work: (transaction: ReadModelTransaction<Row>) => Promise<T>) =>
      db.write(async (tx) => {
        await fenced(tx);
        return withBatchedTable<Row, T>(
          { readModel: name, table: shadow, fields, dialect: postgresqlDialect, tx },
          ({ table: batched, client, executor }) =>
            work({
              table: batched,
              client,
              checkpointStore: checkpointsIn(tx),
              restrictedPersons: createSqlRestrictedPersonsStore({
                db: tx,
                table: restrictedPersons,
                positions: restrictedPositions,
                dialect: postgresqlDialect,
              }),
              unsettled: (args) =>
                selectUnsettled({
                  ...args,
                  readModel: name,
                  table: shadow,
                  fields,
                  dialect: postgresqlDialect,
                  executor,
                }) as Promise<readonly Row[]>,
            }),
        );
      }),
    commit: async ({ subscriber, position, marks = {} }) => {
      try {
        await db.write((tx) =>
          withBatchedWrites(tx, async (tx) => {
            await lock(tx, subscriber);
            await fenced(tx);
            const live = await tableExists(tx, schema, table);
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

export interface DropPostgresqlReadModelArgs
  extends DropReadModelArgs,
    Pick<
      OpenPostgresqlReadModelArgs,
      "db" | "tablePrefix" | "checkpoints" | "checkpointsLockKey" | "tenantFence" | "fenceLock"
    > {}

export interface DropPostgresqlReadModelFunction {
  (args: DropPostgresqlReadModelArgs): Promise<boolean>;
}

// A view of the app's own holds the table back: it is emptied instead, which leaves as little of
// anyone, and `CASCADE` would take what is not Bounda's to drop. Not under a foreign key of the
// app's own, whose rows the deletion could take along. One block, because the driver fails a
// transaction in which any statement failed, savepoint or not.
const dropOrEmptyStatement = (table: string): string => `DO $bounda$ BEGIN
  ${dropReadModelStatements(table).join(";\n  ")};
EXCEPTION WHEN dependent_objects_still_exist THEN
  IF EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE contype = 'f' AND confrelid = to_regclass('${quoteIdentifier(table)}')
  ) THEN
    RAISE;
  END IF;
  ${emptyReadModelStatements(table).join(";\n  ")};
END $bounda$`;

// The locks in the order a rebuild's `commit` takes them.
export const dropPostgresqlReadModel: DropPostgresqlReadModelFunction = ({
  db,
  tablePrefix,
  checkpoints,
  checkpointsLockKey,
  tenantFence,
  fenceLock,
  name,
  subscriber,
  forgotten = false,
  decide,
}) => {
  const fence = createSqlTenantFence({
    table: tenantFence,
    dialect: postgresqlDialect,
    lock: fenceLock,
  });
  return fence.guard(db, forgotten ? "forgotten" : undefined).write(async (tx) => {
    for (const key of [subscriber, rebuildFencing(name).lock]) {
      await tx.run("SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))", [
        checkpointsLockKey,
        key,
      ]);
    }
    const store = createSqlCheckpointStore({
      dialect: postgresqlDialect,
      db: tx,
      table: checkpoints,
    });
    if (!(await decide(store))) return false;
    await tx.run(dropOrEmptyStatement(tableNameFor({ prefix: tablePrefix, readModel: name })), []);
    return true;
  });
};
