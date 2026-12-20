import { ConfigurationError } from "../../contracts/errors.ts";
import type { FieldsRecord } from "../../modules/view.ts";
import {
  type RestrictedPersonsStore,
  type RestrictedReads,
  restrictedFieldsOf,
} from "../storage/restricted-persons.ts";
import { FORGOTTEN_KEY, keyFieldOf, RETAINED_KEY_PREFIX } from "../storage/sealed-fields.ts";
import type { Table } from "../storage/table.ts";
import type { SqlDialect } from "./dialect.ts";
import { quoteIdentifier } from "./identifiers.ts";
import { WHOLE_PERSON } from "./person-store.ts";
import { columnsOf } from "./read-model-schema.ts";
import { createSqlTable, type SqlCondition, type SqlExecutor } from "./sql-table.ts";

export interface CreateSqlRestrictedPersonsStoreArgs {
  readonly db: SqlExecutor;
  /**
   * Already quoted, as `positions`.
   */
  readonly table: string;
  readonly positions: string;
  readonly dialect: Pick<SqlDialect, "placeholder">;
}

export interface CreateSqlRestrictedPersonsStoreFunction {
  (args: CreateSqlRestrictedPersonsStoreArgs): RestrictedPersonsStore;
}

/**
 * The read side's copy of who is restricted, on the SQL SQLite and PostgreSQL both speak. Written
 * by one subscriber per database, in the transaction that moves its checkpoint.
 */
export const createSqlRestrictedPersonsStore: CreateSqlRestrictedPersonsStoreFunction = ({
  db,
  table,
  positions,
  dialect,
}) => {
  const p = dialect.placeholder;
  const insert = (person: string, source: string, category: string): Promise<void> =>
    db.run(
      `INSERT INTO ${table} ("person", "source", "category") VALUES (${p(1)}, ${p(2)}, ${p(3)}) ON CONFLICT ("person", "source", "category") DO NOTHING`,
      [person, source, category],
    );
  return {
    // The upsert keeps the greater position and locks the row, so a writer of an older event
    // beside it, in another transaction, waits and then reads the newer one. No `WHERE` or
    // `RETURNING` on the upsert: the one CI run whose upsert had both crashed libSQL's native code
    // on Windows (0xC0000005).
    advance: async (person, position) => {
      await db.run(
        `INSERT INTO ${positions} ("person", "position") VALUES (${p(1)}, ${p(2)}) ON CONFLICT ("person") DO UPDATE SET "position" = CASE WHEN ${positions}."position" > excluded."position" THEN ${positions}."position" ELSE excluded."position" END`,
        [person, position],
      );
      const [held] = await db.all(`SELECT "position" FROM ${positions} WHERE "person" = ${p(1)}`, [
        person,
      ]);
      return Number(held?.position) === position;
    },
    clear: async () => {
      await db.run(`DELETE FROM ${table}`, []);
      await db.run(`DELETE FROM ${positions}`, []);
    },
    request: async (person, restrictions) => {
      await db.run(`DELETE FROM ${table} WHERE "person" = ${p(1)}`, [person]);
      for (const { ground, categories } of restrictions) {
        for (const category of categories ?? [WHOLE_PERSON]) {
          await insert(person, ground, category);
        }
      }
    },
  };
};

export interface RestrictedRowsConditionArgs {
  /**
   * The copy's table, already quoted.
   */
  readonly restrictedPersons: string;
  /**
   * The column that names the row's person, qualified and quoted.
   */
  readonly person: string;
  readonly categories: readonly string[];
  readonly dialect: Pick<SqlDialect, "placeholder">;
}

export interface RestrictedRowsConditionFunction {
  (args: RestrictedRowsConditionArgs): SqlCondition;
}

// The copy is named, not aliased, so no alias of the statement around it can stand for it.
const requestedSql = (
  { restrictedPersons, person }: Omit<RestrictedRowsConditionArgs, "categories" | "dialect">,
  among: readonly string[],
): string =>
  `NOT EXISTS (SELECT 1 FROM ${restrictedPersons} WHERE ${restrictedPersons}."person" = ${person} AND ${restrictedPersons}."category" IN (${among.join(", ")}))`;

const requestedCategories = (categories: readonly string[]): readonly string[] => [
  WHOLE_PERSON,
  ...categories,
];

/**
 * True for a row whose person asked for no restriction that covers it: neither as a whole nor in a
 * category of the read model.
 */
export const restrictedRowsCondition: RestrictedRowsConditionFunction = ({
  categories,
  dialect,
  ...names
}) => {
  return (offset) => {
    const params = requestedCategories(categories);
    return {
      sql: requestedSql(
        names,
        params.map((_, index) => dialect.placeholder(offset + index + 1)),
      ),
      params,
    };
  };
};

export interface RetainedRowsConditionArgs {
  /**
   * The key columns of the row, qualified and quoted.
   */
  readonly keys: readonly string[];
  /**
   * Those of the fields kept in the clear.
   */
  readonly clear: readonly string[];
  readonly dialect: Pick<SqlDialect, "literal">;
}

export interface RetainedRowsConditionFunction {
  (args: RetainedRowsConditionArgs): string;
}

const RETAINED_PATTERN = `${RETAINED_KEY_PREFIX}%`;

const noneRetained = (keys: readonly string[], { literal }: Pick<SqlDialect, "literal">): string =>
  keys
    .map((key) => `(${key} IS NULL OR ${key} NOT LIKE ${literal(RETAINED_PATTERN)})`)
    .join(" AND ");

/**
 * True for a row a query on no basis reads, for what forgettings kept under an erasure exemption:
 * one with no value under a key they kept, or with one under a key in force and none of those kept
 * in the clear. It binds no parameter.
 */
export const retainedRowsCondition: RetainedRowsConditionFunction = ({ keys, clear, dialect }) => {
  const inForce = keys
    .map(
      (key) =>
        `(${key} <> ${dialect.literal(FORGOTTEN_KEY)} AND ${key} NOT LIKE ${dialect.literal(RETAINED_PATTERN)})`,
    )
    .join(" OR ");
  const mixed =
    clear.length === 0 ? `(${inForce})` : `(${noneRetained(clear, dialect)} AND (${inForce}))`;
  return `((${noneRetained(keys, dialect)}) OR ${mixed})`;
};

export interface CreateSqlRestrictedReadsArgs {
  readonly readModel: string;
  /**
   * The read model's table, unquoted.
   */
  readonly table: string;
  readonly fields: FieldsRecord;
  readonly dialect: SqlDialect;
  readonly executor: SqlExecutor;
  /**
   * The copy's table, already quoted, in the same database.
   */
  readonly restrictedPersons: string;
}

export interface CreateSqlRestrictedReadsFunction {
  <Row extends object>(args: CreateSqlRestrictedReadsArgs): RestrictedReads<Row>;
}

// Within the hundred parameters a Durable Object's SQLite binds to one statement, the condition's
// own included.
const BOUND_PARAMETERS = 100;

/**
 * `RestrictedReads` over the read model's table and the copy beside it, filtered in the statement
 * itself, so a page and a count leave the rows out before they are cut or counted.
 */
export const createSqlRestrictedReads: CreateSqlRestrictedReadsFunction = <Row extends object>({
  readModel,
  table,
  fields,
  dialect,
  executor,
  restrictedPersons,
}: CreateSqlRestrictedReadsArgs): RestrictedReads<Row> => {
  const restricted = restrictedFieldsOf(fields);
  const tableOf = (reads?: SqlCondition, kept?: Readonly<Record<string, string>>) =>
    createSqlTable<Row>({
      readModel,
      table,
      fields,
      dialect,
      executor,
      ...(reads ? { reads } : {}),
      ...(kept ? { kept } : {}),
    });
  const plain = tableOf();
  const columns = columnsOf({ readModel, fields, dialect });
  const columnOf = (field: string) =>
    quoteIdentifier(columns.find((column) => column.field === field)?.name ?? field);
  const qualified = (field: string) => `${quoteIdentifier(table)}.${columnOf(field)}`;
  const requested =
    restricted === null
      ? null
      : restrictedRowsCondition({
          restrictedPersons,
          person: qualified(restricted.person),
          categories: restricted.categories,
          dialect,
        });
  const unrestricted = (): Table<Row> => {
    if (restricted === null || requested === null) return plain;
    if (restricted.keyFields.length === 0) return tableOf(requested);
    const retained = retainedRowsCondition({
      keys: restricted.keyFields.map(qualified),
      clear: restricted.clearKeyFields.map(qualified),
      dialect,
    });
    const kept = Object.entries(restricted.keyFieldByIndex).map(([index, key]) => [
      index,
      `(${qualified(key)} IS NOT NULL AND ${qualified(key)} LIKE ${dialect.literal(RETAINED_PATTERN)})`,
    ]);
    return tableOf((offset) => {
      const { sql, params } = requested(offset);
      return { sql: `${sql} AND ${retained}`, params };
    }, Object.fromEntries(kept));
  };
  const tables = {
    unrestricted: unrestricted(),
    retained: requested === null ? plain : tableOf(requested),
  };
  return {
    ...tables,
    condition: (view, alias, matching) => {
      // Unquoted, an alias reads as the copy's name, in either engine, whatever its case.
      if (alias !== undefined && `"${alias.toLowerCase()}"` === restrictedPersons) {
        throw new ConfigurationError(
          `Read model "${readModel}": the alias "${alias}" names the table of who is restricted; alias the read model's table otherwise`,
        );
      }
      if (restricted === null) return "(1 = 1)";
      const on = (field: string) => `${alias ?? quoteIdentifier(table)}.${columnOf(field)}`;
      const person = on(restricted.person);
      // Always true, yet on the same column, so an alias the statement lacks fails on every basis.
      if (view === "all") return `(${person} IS NULL OR ${person} IS NOT NULL)`;
      const requestedPart = requestedSql(
        { restrictedPersons, person },
        requestedCategories(restricted.categories).map(dialect.literal),
      );
      if (view === "retained" || restricted.keyFields.length === 0) return `(${requestedPart})`;
      const keys = restricted.keyFields.map(on);
      if (matching === undefined) return `(${requestedPart} AND ${noneRetained(keys, dialect)})`;
      const read = retainedRowsCondition({
        keys,
        clear: restricted.clearKeyFields.map(on),
        dialect,
      });
      const matched = matching.map((field) => on(keyFieldOf(field)));
      return `(${[requestedPart, read, ...(matched.length === 0 ? [] : [noneRetained(matched, dialect)])].join(" AND ")})`;
    },
    among: async (persons, view) => {
      const found = new Set<string>();
      if (restricted === null || view === "all" || persons.length === 0) return found;
      const distinct = [...new Set(persons)];
      const perStatement = Math.max(1, BOUND_PARAMETERS - restricted.categories.length - 2);
      for (let start = 0; start < distinct.length; start += perStatement) {
        const chunk = distinct.slice(start, start + perStatement);
        const names = chunk.map((_, index) => dialect.placeholder(index + 1)).join(", ");
        const leftOut = restrictedRowsCondition({
          restrictedPersons,
          person: `"p"."person"`,
          categories: restricted.categories,
          dialect,
        })(chunk.length);
        const rows = await executor.all(
          `SELECT "p"."person" FROM (SELECT DISTINCT "person" FROM ${restrictedPersons} WHERE "person" IN (${names})) AS "p" WHERE NOT (${leftOut.sql})`,
          [...chunk, ...leftOut.params],
        );
        for (const row of rows) found.add(String(row.person));
      }
      return found;
    },
  };
};
