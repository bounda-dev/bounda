import type { FieldsRecord } from "../../modules/view.ts";
import type { StoredReadClient, Table, Where } from "../storage/table.ts";
import type { SqlDialect } from "./dialect.ts";
import { fromSnakeCase, quoteIdentifier } from "./identifiers.ts";
import { buildLimit, buildOrderBy, buildWhere, columnFor } from "./query-builder.ts";
import { type ColumnDefinition, columnsOf } from "./read-model-schema.ts";

/**
 * The two calls a SQL table needs from a driver. Adapters implement it over their client; the
 * statements arrive with the dialect's placeholders and already encoded parameters.
 */
export interface SqlExecutor {
  run(sql: string, params: readonly unknown[]): Promise<void>;
  all(sql: string, params: readonly unknown[]): Promise<readonly Record<string, unknown>[]>;
}

export interface DecodeRowArgs {
  readonly row: Readonly<Record<string, unknown>>;
  readonly columns: readonly ColumnDefinition[];
  readonly dialect: SqlDialect;
}

export interface DecodeRowFunction {
  <Row extends object>(args: DecodeRowArgs): Row;
}

export const decodeRow: DecodeRowFunction = <Row extends object>({
  row,
  columns,
  dialect,
}: DecodeRowArgs): Row => {
  const byName = new Map(columns.map((column) => [column.name, column]));
  const decoded: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(row)) {
    const column = byName.get(name);
    if (column === undefined) {
      decoded[fromSnakeCase(name)] = value;
      continue;
    }
    const fieldValue = dialect.decode(column.type, value);
    if (fieldValue !== undefined) decoded[column.field] = fieldValue;
  }
  return decoded as Row;
};

/**
 * A condition every read of a table adds to its own, its placeholders numbered past `offset`.
 */
export interface SqlCondition {
  (offset: number): { readonly sql: string; readonly params: readonly unknown[] };
}

export interface CreateSqlTableArgs {
  readonly readModel: string;
  readonly table: string;
  readonly fields: FieldsRecord;
  readonly dialect: SqlDialect;
  readonly executor: SqlExecutor;
  /**
   * Added to the condition of `findOne`, `findMany` and `count`; writes never see it.
   */
  readonly reads?: SqlCondition;
  /**
   * By field, the condition true for a row whose value there those reads take for no value.
   */
  readonly kept?: Readonly<Record<string, string>>;
}

export interface UpsertClauseFunction {
  (columns: readonly ColumnDefinition[]): string;
}

// What an `INSERT` does on a row already there, to leave it as the one given.
export const upsertClause: UpsertClauseFunction = (columns) => {
  const updates = columns
    .filter((column) => !column.primaryKey)
    .map((column) => `${quoteIdentifier(column.name)} = excluded.${quoteIdentifier(column.name)}`);
  return updates.length === 0 ? "DO NOTHING" : `DO UPDATE SET ${updates.join(", ")}`;
};

export interface CreateSqlTableFunction {
  <Row extends object>(args: CreateSqlTableArgs): Table<Row>;
}

/**
 * `Table<Row>` over any SQL engine the dialect describes: idempotent writes through
 * `ON CONFLICT`, reads with allow-listed columns only.
 */
export const createSqlTable: CreateSqlTableFunction = <Row extends object>({
  readModel,
  table,
  fields,
  dialect,
  executor,
  reads,
  kept = {},
}: CreateSqlTableArgs): Table<Row> => {
  const columns = columnsOf({ readModel, fields, dialect });
  const readWhere = (where: Where<Row> | undefined) => {
    const clause = buildWhere({ where, columns, dialect, kept });
    if (reads === undefined) return clause;
    const added = reads(clause.params.length);
    return {
      sql: `${clause.sql === "" ? " WHERE" : `${clause.sql} AND`} ${added.sql}`,
      params: [...clause.params, ...added.params],
    };
  };
  const primaryKey = columns.find((column) => column.primaryKey) as ColumnDefinition;
  const target = quoteIdentifier(table);
  const columnList = columns.map((column) => quoteIdentifier(column.name)).join(", ");

  const encodeRow = (row: Partial<Row>): unknown[] =>
    columns.map((column) => dialect.encode(column.type, Reflect.get(row, column.field)));

  const placeholders = (count: number, offset = 0): string =>
    Array.from({ length: count }, (_, index) => dialect.placeholder(offset + index + 1)).join(", ");

  const insert = (row: Row, onConflict: string): Promise<void> =>
    executor.run(
      `INSERT INTO ${target} (${columnList}) VALUES (${placeholders(columns.length)}) ON CONFLICT (${quoteIdentifier(primaryKey.name)}) ${onConflict}`,
      encodeRow(row),
    );

  const select = async (args: {
    readonly where?: Where<Row>;
    readonly orderBy?: { readonly field: keyof Row & string; readonly direction: "asc" | "desc" };
    readonly limit?: number;
    readonly offset?: number;
  }): Promise<readonly Row[]> => {
    const where = readWhere(args.where);
    const order = buildOrderBy({ orderBy: args.orderBy, columns });
    const limit = buildLimit({
      limit: args.limit,
      offset: args.offset,
      dialect,
      paramOffset: where.params.length,
    });
    const rows = await executor.all(
      `SELECT ${columnList} FROM ${target}${where.sql}${order}${limit.sql}`,
      [...where.params, ...limit.params],
    );
    return rows.map((row) => decodeRow<Row>({ row, columns, dialect }));
  };

  return {
    upsert: (row) => insert(row, upsertClause(columns)),
    insert: (row) => insert(row, "DO NOTHING"),
    update: async (where, patch) => {
      const entries = Object.entries(patch).filter(([, value]) => value !== undefined);
      if (entries.length === 0) return;
      const params: unknown[] = [];
      const assignments = entries.map(([field, value]) => {
        const column = columnFor({ field, columns });
        params.push(dialect.encode(column.type, value));
        return `${quoteIdentifier(column.name)} = ${dialect.placeholder(params.length)}`;
      });
      const clause = buildWhere({ where, columns, dialect, offset: params.length });
      await executor.run(`UPDATE ${target} SET ${assignments.join(", ")}${clause.sql}`, [
        ...params,
        ...clause.params,
      ]);
    },
    delete: async (where) => {
      const clause = buildWhere({ where, columns, dialect });
      await executor.run(`DELETE FROM ${target}${clause.sql}`, clause.params);
    },
    findOne: async (where) => (await select({ where, limit: 1 }))[0] ?? null,
    findMany: (args = {}) => select(args),
    count: async (where) => {
      const clause = readWhere(where);
      const [row] = await executor.all(
        `SELECT COUNT(*) AS count FROM ${target}${clause.sql}`,
        clause.params,
      );
      return Number(row?.count ?? 0);
    },
  };
};

export interface CreateSqlReadClientArgs<Raw> {
  readonly readModel: string;
  readonly fields: FieldsRecord;
  readonly dialect: SqlDialect;
  readonly executor: SqlExecutor;
  readonly raw: Raw;
}

export interface CreateSqlReadClientFunction {
  <Row extends object, Raw>(args: CreateSqlReadClientArgs<Raw>): StoredReadClient<Row, Raw>;
}

/**
 * `StoredReadClient` for hand-written SQL: rows come back decoded like the table's, `raw` is the driver.
 */
export const createSqlReadClient: CreateSqlReadClientFunction = <Row extends object, Raw>({
  readModel,
  fields,
  dialect,
  executor,
  raw,
}: CreateSqlReadClientArgs<Raw>): StoredReadClient<Row, Raw> => {
  const columns = columnsOf({ readModel, fields, dialect });
  const all = async (sql: string, params: readonly unknown[] = []): Promise<readonly Row[]> =>
    (await executor.all(sql, params)).map((row) => decodeRow<Row>({ row, columns, dialect }));
  return {
    get: async (sql, params) => (await all(sql, params))[0] ?? null,
    all,
    raw,
  };
};
