import { ConfigurationError } from "../../contracts/errors.ts";
import type { FieldsRecord, FieldType } from "../../modules/view.ts";
import { FROM_FIELD_SUFFIX } from "../storage/sealed-fields.ts";
import type { SqlDialect } from "./dialect.ts";
import { assertIdentifier, quoteIdentifier, toSnakeCase } from "./identifiers.ts";

// `field` is the TypeScript name, `name` the column's.
export interface ColumnDefinition {
  readonly field: string;
  readonly name: string;
  readonly type: FieldType;
  readonly sqlType: string;
  readonly collation: string | null;
  readonly nullable: boolean;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly indexed: boolean;
  // How the index is built, when not as the engine does by default.
  readonly indexMethod?: "hash";
}

export interface ColumnsOfArgs {
  readonly readModel: string;
  readonly fields: FieldsRecord;
  readonly dialect: SqlDialect;
}

export interface ColumnsOfFunction {
  (args: ColumnsOfArgs): readonly ColumnDefinition[];
}

/**
 * Maps a view's `fields` to columns in declaration order. Throws `ConfigurationError` unless
 * exactly one field is the primary key, it is not `json`, and every column name is a valid
 * identifier after snake_casing.
 */
export const columnsOf: ColumnsOfFunction = ({ readModel, fields, dialect }) => {
  const columns = Object.entries(fields).map(
    ([field, definition]): ColumnDefinition => ({
      field,
      name: assertIdentifier({
        name: toSnakeCase(field),
        subject: `Read model "${readModel}": column for field`,
      }),
      type: definition.type,
      sqlType: dialect.columnType(definition.type),
      collation: dialect.collation(definition.type),
      nullable: definition.isOptional && !definition.isPrimaryKey,
      primaryKey: definition.isPrimaryKey,
      unique: definition.isUnique,
      indexed: definition.isIndexed,
      // It may name many persons: PostgreSQL refuses a B-tree entry over a third of a page.
      ...(isFromField(field) && dialect.name === "postgresql" ? { indexMethod: "hash" } : {}),
    }),
  );
  const primaryKeys = columns.filter((column) => column.primaryKey);
  if (primaryKeys.length === 0) {
    throw new ConfigurationError(`Read model "${readModel}" declares no primary key field`);
  }
  if (primaryKeys.length > 1) {
    throw new ConfigurationError(
      `Read model "${readModel}" declares more than one primary key field: ${primaryKeys
        .map((column) => column.field)
        .join(", ")}`,
    );
  }
  const [primaryKey] = primaryKeys as [ColumnDefinition];
  if (primaryKey.type === "json") {
    throw new ConfigurationError(
      `Read model "${readModel}": primary key field "${primaryKey.field}" is json, which has no order to page by; make it a string, number or date`,
    );
  }
  return columns;
};

const indexName = (table: string, column: ColumnDefinition): string =>
  quoteIdentifier(`${table}_${column.name}_idx`);

const isFromField = (field: string): boolean => field.endsWith(FROM_FIELD_SUFFIX);

// Few rows hold a value copied from someone else, so the index of that field leaves out the rest.
const createIndex = (table: string, column: ColumnDefinition): string => {
  const quoted = quoteIdentifier(column.name);
  const some = isFromField(column.field) ? ` WHERE ${quoted} IS NOT NULL` : "";
  const using = column.indexMethod === undefined ? "" : ` USING ${column.indexMethod}`;
  return `CREATE INDEX IF NOT EXISTS ${indexName(table, column)} ON ${quoteIdentifier(table)}${using} (${quoted})${some}`;
};

const typeClause = (column: ColumnDefinition): string =>
  column.collation === null ? column.sqlType : `${column.sqlType} COLLATE "${column.collation}"`;

const columnClause = (column: ColumnDefinition): string =>
  [
    quoteIdentifier(column.name),
    typeClause(column),
    column.primaryKey ? "PRIMARY KEY" : column.nullable ? "" : "NOT NULL",
    column.unique && !column.primaryKey ? "UNIQUE" : "",
  ]
    .filter((part) => part !== "")
    .join(" ");

export interface CreateTableStatementsArgs {
  readonly table: string;
  readonly columns: readonly ColumnDefinition[];
}

export interface CreateTableStatementsFunction {
  (args: CreateTableStatementsArgs): readonly string[];
}

/**
 * `CREATE TABLE IF NOT EXISTS` plus one `CREATE INDEX IF NOT EXISTS` per indexed column. Valid in
 * SQLite and PostgreSQL.
 */
export const createTableStatements: CreateTableStatementsFunction = ({ table, columns }) => [
  `CREATE TABLE IF NOT EXISTS ${quoteIdentifier(table)} (${columns.map(columnClause).join(", ")})`,
  ...columns
    .filter((column) => column.indexed && !column.primaryKey && !column.unique)
    .map((column) => createIndex(table, column)),
];

/**
 * A column as the engine reports it: its name, its declared type, the collation it names (`null`
 * for the engine's default), and whether it is the primary key, unique on its own, or the first
 * column of an index.
 */
export interface ExistingColumn {
  readonly name: string;
  readonly sqlType: string;
  readonly collation: string | null;
  readonly primaryKey: boolean;
  readonly unique: boolean;
  readonly indexed: boolean;
}

export interface EvolveTableStatementsArgs {
  readonly readModel: string;
  readonly table: string;
  readonly columns: readonly ColumnDefinition[];
  readonly existing: readonly ExistingColumn[];
}

export interface EvolveTableStatementsFunction {
  (args: EvolveTableStatementsArgs): readonly string[];
}

const sameType = (a: string, b: string): boolean =>
  a.trim().toLowerCase() === b.trim().toLowerCase();

const uniqueIndexName = (table: string, column: ColumnDefinition): string =>
  quoteIdentifier(`${table}_${column.name}_key`);

/**
 * The statements that bring an existing table up to the current `fields`. Evolution is additive:
 * new fields become nullable columns (existing rows have no value for them), a field newly
 * `unique` or indexed gets its index, and a column takes the dialect's collation in place, which
 * changes the order of its rows but none of their values. A field that disappeared, changed type,
 * moved the primary key or stopped being unique is an error naming the read model, because
 * rebuilding a table silently would drop data. `bounda rebuild` does it on purpose.
 */
export const evolveTableStatements: EvolveTableStatementsFunction = ({
  readModel,
  table,
  columns,
  existing,
}) => {
  const byName = new Map(existing.map((column) => [column.name, column]));
  const needsRebuild = (change: string): ConfigurationError =>
    new ConfigurationError(
      `Read model "${readModel}": ${change} needs a rebuild: run \`bounda rebuild ${readModel}\``,
    );
  const removed = existing.filter((column) => !columns.some((c) => c.name === column.name));
  if (removed.length > 0) {
    throw needsRebuild(
      `table "${table}" has columns that are no longer in fields (${removed
        .map((column) => column.name)
        .join(", ")}). Removing a field`,
    );
  }
  const oldKey = existing.find((column) => column.primaryKey)?.name;
  const newKey = columns.find((column) => column.primaryKey)?.name;
  if (oldKey !== undefined && oldKey !== newKey) {
    throw needsRebuild(
      `the primary key of table "${table}" is "${oldKey}" but fields now declare "${newKey}". Moving the primary key`,
    );
  }
  for (const column of columns) {
    const current = byName.get(column.name);
    if (current === undefined) continue;
    if (!sameType(current.sqlType, column.sqlType)) {
      throw needsRebuild(
        `column "${column.name}" is ${current.sqlType} in table "${table}" but fields now declare ${column.sqlType}. Changing a field's type`,
      );
    }
    if (current.unique && !column.unique) {
      throw needsRebuild(
        `column "${column.name}" is unique in table "${table}" but fields no longer say so. Dropping \`unique()\``,
      );
    }
  }
  const quotedTable = quoteIdentifier(table);
  return columns.flatMap((column) => {
    const current = byName.get(column.name);
    const quoted = quoteIdentifier(column.name);
    return [
      ...(current === undefined
        ? [`ALTER TABLE ${quotedTable} ADD COLUMN ${quoted} ${typeClause(column)}`]
        : []),
      ...(current !== undefined && current.collation !== column.collation
        ? [`ALTER TABLE ${quotedTable} ALTER COLUMN ${quoted} TYPE ${typeClause(column)}`]
        : []),
      ...(column.unique && !column.primaryKey && current?.unique !== true
        ? [
            `CREATE UNIQUE INDEX IF NOT EXISTS ${uniqueIndexName(table, column)} ON ${quotedTable} (${quoted})`,
          ]
        : []),
      ...(column.indexed && !column.unique && !column.primaryKey && current?.indexed !== true
        ? [createIndex(table, column)]
        : []),
    ];
  });
};

// `retired` is the name the live table takes for the instant between the swap and its drop.
export interface RebuildTables {
  readonly shadow: string;
  readonly retired: string;
}

export interface RebuildTablesForFunction {
  (table: string): RebuildTables;
}

/**
 * `<table>__rebuild` and `<table>__retired`. Read-model names are camelCase, so their snake_case
 * tables never contain a double underscore and neither name can collide with another read model.
 */
export const rebuildTablesFor: RebuildTablesForFunction = (table) => ({
  shadow: assertIdentifier({ name: `${table}__rebuild`, subject: "Table name" }),
  retired: assertIdentifier({ name: `${table}__retired`, subject: "Table name" }),
});

export interface ShadowTableStatementsArgs {
  readonly table: string;
  readonly columns: readonly ColumnDefinition[];
}

export interface ShadowTableStatementsFunction {
  (args: ShadowTableStatementsArgs): readonly string[];
}

/**
 * Drops whatever an interrupted rebuild left behind and creates the shadow table with its indexes.
 */
export const shadowTableStatements: ShadowTableStatementsFunction = ({ table, columns }) => {
  const { shadow, retired } = rebuildTablesFor(table);
  return [
    `DROP TABLE IF EXISTS ${quoteIdentifier(shadow)}`,
    `DROP TABLE IF EXISTS ${quoteIdentifier(retired)}`,
    ...createTableStatements({ table: shadow, columns }),
  ];
};

export interface SwapTableStatementsArgs {
  readonly table: string;
  readonly columns: readonly ColumnDefinition[];
  // A read model rebuilt before its first boot has no live table to retire.
  readonly live: boolean;
}

export interface SwapTableStatementsFunction {
  (args: SwapTableStatementsArgs): readonly string[];
}

/**
 * Makes the shadow table the live one, its indexes under the live table's names; run the
 * statements in one transaction. Index names are global in PostgreSQL and SQLite cannot rename
 * one, so the shadow's indexes are recreated once the retired table, which held those names, is
 * gone.
 */
export const swapTableStatements: SwapTableStatementsFunction = ({ table, columns, live }) => {
  const { shadow, retired } = rebuildTablesFor(table);
  const indexed = columns.filter(
    (column) => column.indexed && !column.primaryKey && !column.unique,
  );
  return [
    ...(live
      ? [`ALTER TABLE ${quoteIdentifier(table)} RENAME TO ${quoteIdentifier(retired)}`]
      : []),
    `ALTER TABLE ${quoteIdentifier(shadow)} RENAME TO ${quoteIdentifier(table)}`,
    `DROP TABLE IF EXISTS ${quoteIdentifier(retired)}`,
    ...indexed.map((column) => `DROP INDEX IF EXISTS ${indexName(shadow, column)}`),
    ...indexed.map((column) => createIndex(table, column)),
  ];
};

export interface DropTableStatementsFunction {
  (table: string): readonly string[];
}

/**
 * What `abort` runs: the shadow table goes, the live one is not touched.
 */
export const dropShadowTableStatements: DropTableStatementsFunction = (table) => [
  `DROP TABLE IF EXISTS ${quoteIdentifier(rebuildTablesFor(table).shadow)}`,
];
