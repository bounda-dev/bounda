import type { FieldsRecord } from "../../modules/view.ts";
import type { StoredReadClient, Table, Where } from "../storage/table.ts";
import type { SqlTransaction } from "./database.ts";
import type { SqlDialect } from "./dialect.ts";
import { type HeldRow, heldRowsStatements, plainValue } from "./held-rows.ts";
import { columnFor } from "./query-builder.ts";
import { type ColumnDefinition, columnsOf } from "./read-model-schema.ts";
import { createSqlReadClient, createSqlTable, decodeRow, type SqlExecutor } from "./sql-table.ts";

export interface SqlTableBatchArgs {
  readonly readModel: string;
  readonly table: string;
  readonly fields: FieldsRecord;
  readonly dialect: SqlDialect;
  readonly tx: SqlTransaction;
}

/**
 * A table and the client beside it, within one transaction.
 */
export interface SqlTableBatch<Row extends object> {
  readonly table: Table<Row>;
  readonly client: StoredReadClient<Row, unknown>;
  /**
   * What every other statement of the transaction on the table goes through.
   */
  readonly executor: SqlExecutor;
}

export interface WithBatchedTableFunction {
  <Row extends object, T>(
    args: SqlTableBatchArgs,
    work: (batch: SqlTableBatch<Row>) => Promise<T>,
  ): Promise<T>;
}

// A projection may write any number of rows for one event.
const MAX_HELD_ROWS = 1_000;

/**
 * Runs `work` over the table of a read model with its writes held back, those to one row made one,
 * and sent many rows to a statement: before any read they may change the answer of, and as `work`
 * resolves. What `work` sees is what it would without it, a statement the engine refuses for what a
 * row holds included, but a failure of the database itself may reject a later call than the one it
 * befell, and every one from then on.
 *
 * Statements are sent in the order their calls are made, without waiting for one another, so the
 * transaction must run them in the order it is given them, as every driver here does. That holds for
 * those run through `client.raw` too: taking it sends what is held, and holds nothing back after.
 */
export const withBatchedTable: WithBatchedTableFunction = async <Row extends object, T>(
  { readModel, table: name, fields, dialect, tx }: SqlTableBatchArgs,
  work: (batch: SqlTableBatch<Row>) => Promise<T>,
): Promise<T> => {
  const columns = columnsOf({ readModel, fields, dialect });
  const primaryKey = columns.find((column) => column.primaryKey) as ColumnDefinition;
  const direct = createSqlTable<Row>({ readModel, table: name, fields, dialect, executor: tx });
  // `jsonb` gives a value back with its keys in another order, so what it says is read from it.
  const readsBack = dialect.name === "sqlite" || columns.every(({ type }) => type !== "json");
  const keyed = primaryKey.type === "string" || primaryKey.type === "number";

  let held = new Map<unknown, HeldRow>();
  // Two rows may pass a unique value from one to the other, which only works in the order written.
  let holding = keyed && columns.every(({ unique }) => !unique);
  let failure: { readonly error: unknown } | undefined;
  let sent: Promise<unknown> = Promise.resolve();
  // Rises with every statement that may have changed a row, so a read under way then is not kept.
  let writes = 0;

  const healthy = (): void => {
    if (failure !== undefined) throw failure.error;
  };

  // Every statement is on its way once this returns, so one sent next runs after them.
  const send = (): Promise<unknown> => {
    const entries = held;
    held = new Map();
    writes += 1;
    const running = Promise.all(
      heldRowsStatements({ table: name, columns, dialect, rows: entries }).map(({ sql, params }) =>
        tx.run(sql, params),
      ),
    ).catch((error: unknown) => {
      failure ??= { error };
      throw error;
    });
    sent = Promise.all([sent, running]);
    // Whoever awaits it is told; `work` may end before anyone does.
    sent.catch(() => undefined);
    return running;
  };

  // Sends what is held, then runs a statement of its own.
  const through = async <Answer>(run: () => Promise<Answer>): Promise<Answer> => {
    healthy();
    if (held.size === 0) {
      writes += 1;
      return run();
    }
    const sending = send();
    const [, answer] = await Promise.all([sending, run()]);
    return answer;
  };

  // `first` sends what is held before, when the entry cannot be made one with what is held of its
  // row. Nothing waits before the entry is in, so a call made meanwhile finds it.
  const hold = async (key: unknown, entry: HeldRow, first = false): Promise<void> => {
    healthy();
    const sending = first ? send() : undefined;
    held.set(key, entry);
    if (held.size >= MAX_HELD_ROWS) await send();
    await sending;
  };

  const encoded = (
    column: ColumnDefinition,
    value: unknown,
  ): { readonly value: unknown } | null => {
    const copy = plainValue(column, value);
    return copy === null ? null : { value: dialect.encode(column.type, copy.value) };
  };

  const encodedRow = (row: object): readonly unknown[] | null => {
    const values: unknown[] = [];
    for (const column of columns) {
      const value = encoded(column, Reflect.get(row, column.field));
      if (value === null) return null;
      values.push(value.value);
    }
    return values;
  };

  const keyOf = (values: readonly unknown[]): unknown => values[columns.indexOf(primaryKey)];

  // The primary key of the one row the condition can match, when it names nothing else.
  const keyIn = (where: Where<Row> | undefined): { readonly value: unknown } | null => {
    const named = Object.entries(where ?? {});
    const [only] = named;
    return holding && only !== undefined && named.length === 1 && only[0] === primaryKey.field
      ? encoded(primaryKey, only[1])
      : null;
  };

  const encodedPatch = (patch: object): ReadonlyMap<ColumnDefinition, unknown> | null => {
    const values = new Map<ColumnDefinition, unknown>();
    for (const [field, given] of Object.entries(patch)) {
      if (given === undefined) continue;
      const column = columnFor({ field, columns });
      const value = column.primaryKey ? null : encoded(column, given);
      if (value === null) return null;
      values.set(column, value.value);
    }
    return values;
  };

  const table: Table<Row> = {
    upsert: async (row) => {
      const values = holding ? encodedRow(row) : null;
      if (values === null) return through(() => direct.upsert(row));
      await hold(keyOf(values), { kind: "row", values, written: true });
    },
    insert: async (row) => {
      const values = holding ? encodedRow(row) : null;
      if (values === null) return through(() => direct.insert(row));
      const key = keyOf(values);
      const entry = held.get(key);
      if (entry?.kind === "row" || entry?.kind === "insert") return healthy();
      await (entry?.kind === "gone"
        ? hold(key, { kind: "row", values, written: true })
        : hold(key, { kind: "insert", values }, entry?.kind === "patch"));
    },
    update: async (where, patch) => {
      const key = keyIn(where);
      const patched = key === null ? null : encodedPatch(patch);
      if (key === null || patched === null) return through(() => direct.update(where, patch));
      const entry = held.get(key.value);
      if (patched.size === 0 || entry?.kind === "gone") return healthy();
      if (entry?.kind === "row") {
        const values = columns.map((column, index) =>
          patched.has(column) ? patched.get(column) : entry.values[index],
        );
        return hold(key.value, { kind: "row", values, written: true });
      }
      const before = entry?.kind === "patch" ? entry.values : [];
      await hold(
        key.value,
        { kind: "patch", values: new Map([...before, ...patched]) },
        entry?.kind === "insert",
      );
    },
    delete: async (where) => {
      const key = keyIn(where);
      if (key === null) return through(() => direct.delete(where));
      await hold(key.value, { kind: "gone", written: true });
    },
    findOne: async (where) => {
      const key = keyIn(where);
      if (key === null) return through(() => direct.findOne(where));
      const entry = held.get(key.value);
      if (entry?.kind === "gone") {
        healthy();
        return null;
      }
      if (entry?.kind === "row" && readsBack) {
        healthy();
        const row = Object.fromEntries(
          columns.map((column, index) => {
            const value = entry.values[index];
            return [column.name, value instanceof Date ? new Date(value) : value];
          }),
        );
        return decodeRow<Row>({ row, columns, dialect });
      }
      if (entry !== undefined) return through(() => direct.findOne(where));
      healthy();
      const before = writes;
      const row = await direct.findOne(where);
      if (writes === before && !held.has(key.value) && held.size < MAX_HELD_ROWS) {
        const values = row === null ? null : encodedRow(row);
        if (row === null) held.set(key.value, { kind: "gone", written: false });
        else if (values !== null && readsBack) {
          held.set(key.value, { kind: "row", values, written: false });
        }
      }
      return row;
    },
    findMany: async (args) => through(() => direct.findMany(args)),
    count: async (where) => through(() => direct.count(where)),
  };
  const executor: SqlExecutor = {
    run: (sql, params) => through(() => tx.run(sql, params)),
    all: (sql, params) => through(() => tx.all(sql, params)),
  };
  const client = createSqlReadClient<Row, unknown>({
    readModel,
    fields,
    dialect,
    executor,
    raw: tx.raw,
  });
  const result = await work({
    table,
    executor,
    client: {
      get: client.get,
      all: client.all,
      get raw() {
        holding = false;
        send().catch(() => undefined);
        return tx.raw;
      },
    },
  });
  await send().catch(() => undefined);
  await sent.catch(() => undefined);
  healthy();
  return result;
};
