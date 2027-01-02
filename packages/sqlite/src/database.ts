import type { SqlExecutor } from "@bounda-dev/core/adapter/sql";
import {
  SQLITE_BUSY_TIMEOUT_MS,
  type SqliteConnection,
  switchToWal,
} from "@bounda-dev/core/adapter/sqlite";
import type { Client, InStatement, InValue, ResultSet, Transaction } from "@libsql/client";
import { SETTLE_WAL } from "./settle.ts";

export interface CreateSqliteDatabaseOptions {
  /**
   * The database is in this process, a file or memory: every statement outside a transaction,
   * the driver's own included, waits its turn behind the write transactions. libSQL waits for a
   * lock by blocking the thread, so a statement that met a transaction of this same process would
   * freeze it until the busy timeout; in memory, it would fail on the one connection.
   */
  readonly local: boolean;
  /**
   * Switches a file to WAL on first use, so other processes keep reading while one writes. The
   * client must already have its busy timeout.
   */
  readonly wal: boolean;
  /**
   * Has the engine refuse every write, whatever statement asks for it: a local database through
   * its connection's `query_only`, a server by running each statement in a read transaction.
   */
  readonly reads?: boolean;
}

export interface LibsqlConnection extends SqliteConnection<Client> {
  /**
   * Resolves once no statement or transaction it started is still running: closing the client
   * under one frees what libSQL's native code is still using.
   */
  settled(): Promise<void>;
  /**
   * Runs `task` on the client with no other statement of this process alongside: between them,
   * never inside a transaction.
   */
  alone<T>(task: () => Promise<T>): Promise<T>;
  /**
   * Moves what a file's WAL holds into the file, for when it is about to close.
   */
  settleWal(): Promise<void>;
}

export interface CreateSqliteDatabaseFunction {
  (client: Client, options: CreateSqliteDatabaseOptions): LibsqlConnection;
}

const toRows = (result: ResultSet): readonly Record<string, unknown>[] =>
  result.rows.map((row) =>
    Object.fromEntries(result.columns.map((column, index) => [column, row[index] ?? null])),
  );

const executorOf = (target: Pick<Client | Transaction, "execute">): SqlExecutor => ({
  run: async (sql, params) => {
    await target.execute({ sql, args: params as InValue[] });
  },
  all: async (sql, params) => toRows(await target.execute({ sql, args: params as InValue[] })),
});

const createSerialQueue = (): (<T>(task: () => Promise<T>) => Promise<T>) => {
  let tail: Promise<unknown> = Promise.resolve();
  return (task) => {
    const next = tail.then(task, task);
    tail = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  };
};

const isBusy = (error: unknown): boolean =>
  error instanceof Error && Reflect.get(error, "code") === "SQLITE_BUSY";

const QUEUED_METHODS: ReadonlySet<PropertyKey> = new Set(["execute", "batch", "executeMultiple"]);

export const createSqliteDatabase: CreateSqliteDatabaseFunction = (
  client,
  { local, wal, reads = false },
) => {
  const serially = createSerialQueue();
  const running = new Set<Promise<unknown>>();
  const tracked = <T>(work: Promise<T>): Promise<T> => {
    running.add(work);
    const done = (): void => {
      running.delete(work);
    };
    work.then(done, done);
    return work;
  };
  let ready: Promise<void> | undefined;
  const prepared = <T>(task: () => Promise<T>): Promise<T> => {
    if (ready === undefined && local && reads) {
      ready = client.execute("PRAGMA query_only = 1").then(() => undefined);
    }
    if (ready === undefined && wal) {
      const switching = switchToWal({ execute: (sql) => client.execute(sql), isBusy });
      ready = switching;
      // A first use that could not switch, say behind another process's long write, leaves the
      // next one to try again rather than failing every statement after it.
      switching.catch(() => {
        if (ready === switching) ready = undefined;
      });
    }
    return ready === undefined ? task() : ready.then(task);
  };
  // A statement that met another connection's write past the busy timeout can leave libSQL's
  // connection inside a transaction nothing ends: it goes on reading and writing what no other
  // connection sees, holds the file's write lock, and loses it all when closed. Its connections
  // are opened afresh instead, while the queue keeps every other statement of the process out.
  const recovering = async <T>(task: () => Promise<T>): Promise<T> => {
    try {
      return await task();
    } catch (error) {
      if (wal && isBusy(error)) await client.reconnect();
      throw error;
    }
  };
  const outside = <T>(task: () => Promise<T>): Promise<T> =>
    tracked(prepared(() => (local ? serially(() => recovering(task)) : task())));
  const direct = executorOf(
    reads && !local
      ? {
          // A libSQL server takes a write in a transaction asked for only to read. One never
          // committed is what keeps nothing of it.
          execute: async (statement: InStatement) => {
            const transaction = await client.transaction("read");
            try {
              return await transaction.execute(statement);
            } finally {
              transaction.close();
            }
          },
        }
      : client,
  );
  const raw = local
    ? new Proxy(client, {
        get: (target, property) => {
          const value: unknown = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          const method = value.bind(target) as (...args: unknown[]) => unknown;
          return QUEUED_METHODS.has(property)
            ? (...args: unknown[]) => outside(async () => method(...args))
            : method;
        },
      })
    : client;
  return {
    raw,
    isBusy,
    alone: (task) => tracked(prepared(() => (local ? serially(task) : task()))),
    // Only once something used the file: before, there is nothing of this connection's to move.
    settleWal: async () => {
      if (!wal || ready === undefined) return;
      await tracked(
        serially(async () => {
          try {
            for (const statement of SETTLE_WAL) await client.execute(statement);
          } finally {
            // The connection may be handed out again before it closes.
            await client.execute(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS}`);
          }
        }),
      ).catch(() => {
        // The WAL keeps it, and whoever opens the file next reads it from there.
      });
    },
    settled: async () => {
      while (running.size > 0) await Promise.allSettled([...running]);
    },
    db: {
      run: (sql, params) => outside(() => direct.run(sql, params)),
      all: (sql, params) => outside(() => direct.all(sql, params)),
      // One write transaction at a time within the process, so it never waits on the engine's busy
      // handler for another transaction of its own.
      write: (work) =>
        tracked(
          prepared(() =>
            serially(() =>
              recovering(async () => {
                const transaction = await client.transaction("write");
                try {
                  const result = await work({
                    ...executorOf(transaction),
                    raw: transaction,
                    // One request to a server, however many statements.
                    batch: async (statements) => {
                      await transaction.batch(
                        statements.map(({ sql, params }) => ({ sql, args: params as InValue[] })),
                      );
                    },
                  });
                  await transaction.commit();
                  return result;
                } catch (error) {
                  await transaction.rollback();
                  throw error;
                }
              }),
            ),
          ),
        ),
    },
  };
};
