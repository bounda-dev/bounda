import {
  BOUNDA_AGGREGATE,
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  TENANT_FORGOTTEN_EVENT,
} from "../../modules/bounda-events.ts";
import type { SqlDialect } from "./dialect.ts";

export interface PersonalCategoriesTableStatementArgs {
  readonly dialect: Pick<SqlDialect, "name">;
  /**
   * Already quoted.
   */
  readonly table: string;
}

export interface PersonalCategoriesTableStatementFunction {
  (args: PersonalCategoriesTableStatementArgs): string;
}

/**
 * The statement that creates the catalogue of personal categories
 * `PersonalKeyStore.recordedCategories` reads: one row per category a key was ever added in.
 */
export const personalCategoriesTableStatement: PersonalCategoriesTableStatementFunction = ({
  dialect,
  table,
}) =>
  `CREATE TABLE IF NOT EXISTS ${table} (
    "category" TEXT NOT NULL PRIMARY KEY
  )${dialect.name === "sqlite" ? " WITHOUT ROWID" : ""}`;

export interface FillPersonalCategoriesStatementArgs {
  /**
   * Both already quoted.
   */
  readonly table: string;
  readonly keys: string;
}

export interface FillPersonalCategoriesStatementFunction {
  (args: FillPersonalCategoriesStatementArgs): string;
}

/**
 * The statement that records in the catalogue the category of every key the store holds, for the
 * migration that creates the catalogue over keys added before it.
 */
export const fillPersonalCategoriesStatement: FillPersonalCategoriesStatementFunction = ({
  table,
  keys,
}) =>
  `INSERT INTO ${table} ("category") SELECT DISTINCT "category" FROM ${keys} WHERE TRUE ON CONFLICT DO NOTHING`;

export interface FillNamedCategoriesStatementsArgs {
  readonly dialect: Pick<SqlDialect, "name">;
  /**
   * All already quoted.
   */
  readonly table: string;
  readonly events: string;
  readonly restrictions: string;
  readonly disclosures: string;
  readonly recipients: string;
  readonly forgottenRecipients: string;
  /**
   * The table of a forget ledger kept in the same database, already quoted, with the columns it
   * has: none where the database keeps no ledger. The storage is migrated before the ledger, whose
   * table may be at an earlier version.
   */
  readonly forgetLedger: { readonly table: string; readonly columns: ReadonlySet<string> };
}

export interface FillNamedCategoriesStatementsFunction {
  (args: FillNamedCategoriesStatementsArgs): readonly string[];
}

// The runtime's events whose payloads name categories, as `categoriesNamedBy` reads them.
const NAMING_TYPES = [
  PERSONAL_DATA_FORGOTTEN_EVENT,
  PERSONAL_DATA_REDACTED_EVENT,
  PROCESSING_RESTRICTED_EVENT,
  PROCESSING_RESTRICTION_LIFT_ANNOUNCED_EVENT,
  PROCESSING_RESTRICTION_LIFTED_EVENT,
  TENANT_FORGOTTEN_EVENT,
];

interface JsonArray {
  readonly from: string;
  readonly where: string;
}

// The elements of the array at `key` of `doc`, of the whole of `doc` when `key` is `null`, as rows
// of `alias`; none where it holds no array.
const arrayAt = (
  dialect: Pick<SqlDialect, "name">,
  doc: string,
  key: string | null,
  alias: string,
): JsonArray => {
  if (dialect.name === "sqlite") {
    const path = key === null ? "'$'" : `'$.${key}'`;
    return {
      from: `json_each(${doc}, ${path}) AS ${alias}`,
      where: `json_type(${doc}, ${path}) = 'array'`,
    };
  }
  const value = key === null ? doc : `${doc}->'${key}'`;
  return {
    from: `jsonb_array_elements(CASE WHEN jsonb_typeof(${value}) = 'array' THEN ${value} ELSE '[]'::jsonb END) AS ${alias}("value")`,
    where: "TRUE",
  };
};

const isKind = (
  dialect: Pick<SqlDialect, "name">,
  alias: string,
  kind: "text" | "object",
): string =>
  dialect.name === "sqlite"
    ? `${alias}."type" = '${kind}'`
    : `jsonb_typeof(${alias}."value") = '${kind === "text" ? "string" : "object"}'`;

const textOf = (dialect: Pick<SqlDialect, "name">, alias: string): string =>
  dialect.name === "sqlite" ? `${alias}."value"` : `${alias}."value" #>> '{}'`;

interface JsonText {
  readonly value: string;
  readonly where: string;
}

// The text at `key` of the object `doc`; none where it holds anything else.
const textAt = (dialect: Pick<SqlDialect, "name">, doc: string, key: string): JsonText =>
  dialect.name === "sqlite"
    ? { value: `json_extract(${doc}, '$.${key}')`, where: `json_type(${doc}, '$.${key}') = 'text'` }
    : { value: `${doc}->>'${key}'`, where: `jsonb_typeof(${doc}->'${key}') = 'string'` };

// The selects of every category a payload, `payload`, names, as `categoriesNamedBy` reads it, of
// each row `from` gives where `where` holds.
const namedIn = (
  dialect: Pick<SqlDialect, "name">,
  from: string,
  where: string,
  payload: string,
): readonly string[] => {
  const listed = ["categories", "retained", "expired"].map((key) => {
    const names = arrayAt(dialect, payload, key, "n");
    return `${textOf(dialect, "n")} FROM ${from}, ${names.from} WHERE ${where} AND ${names.where} AND ${isKind(dialect, "n", "text")}`;
  });
  const nested = (
    [
      ["restrictions", "categories"],
      ["recipients", "categories"],
      ["recipients", "retained"],
    ] as const
  ).map(([outer, key]) => {
    const entries = arrayAt(dialect, payload, outer, "o");
    const names = arrayAt(dialect, `o."value"`, key, "n");
    return `${textOf(dialect, "n")} FROM ${from}, ${entries.from}, ${names.from} WHERE ${where} AND ${entries.where} AND ${isKind(dialect, "o", "object")} AND ${names.where} AND ${isKind(dialect, "n", "text")}`;
  });
  const lifts = arrayAt(dialect, payload, "lifts", "o");
  const lifted = textAt(dialect, `o."value"`, "category");
  return [
    ...listed,
    ...nested,
    `${lifted.value} FROM ${from}, ${lifts.from} WHERE ${where} AND ${lifts.where} AND ${isKind(dialect, "o", "object")} AND ${lifted.where}`,
  ];
};

// What the ledger's entries name, as `categoriesOfEntry` reads them, from the columns it has. Of
// every tenant whose entries it holds: which one the store serves is not known here.
const namedInLedger = (
  dialect: Pick<SqlDialect, "name">,
  { table, columns }: FillNamedCategoriesStatementsArgs["forgetLedger"],
): readonly string[] => {
  const from = `${table} AS l`;
  const named = arrayAt(
    dialect,
    dialect.name === "sqlite" ? `l."categories"` : `l."categories"::jsonb`,
    null,
    "n",
  );
  const disclosed = textAt(
    dialect,
    dialect.name === "sqlite" ? `l."disclosure"` : `l."disclosure"::jsonb`,
    "category",
  );
  return [
    ...(columns.has("categories")
      ? [
          `${textOf(dialect, "n")} FROM ${from}, ${named.from} WHERE ${named.where} AND ${isKind(dialect, "n", "text")}`,
        ]
      : []),
    ...(columns.has("restriction")
      ? namedIn(
          dialect,
          from,
          `l."restriction" IS NOT NULL`,
          dialect.name === "sqlite"
            ? `json_extract(l."restriction", '$.payload')`
            : `(l."restriction"::jsonb->'payload')`,
        )
      : []),
    ...(columns.has("disclosure")
      ? [`${disclosed.value} FROM ${from} WHERE ${disclosed.where}`]
      : []),
  ];
};

/**
 * The statements that record in the catalogue every category a write the store holds names
 * without a key, for the migration that makes those writes record theirs: the runtime's events,
 * restrictions, disclosures, declared recipients, the counts of forgotten ones, and the entries of
 * a forget ledger kept in the same database.
 */
export const fillNamedCategoriesStatements: FillNamedCategoriesStatementsFunction = ({
  dialect,
  table,
  events,
  restrictions,
  disclosures,
  recipients,
  forgottenRecipients,
  forgetLedger,
}) => {
  const insert = (select: string) =>
    `INSERT INTO ${table} ("category") SELECT DISTINCT ${select} ON CONFLICT DO NOTHING`;
  const runtime = `e."aggregate_type" = '${BOUNDA_AGGREGATE}' AND e."type" IN (${NAMING_TYPES.map((type) => `'${type}'`).join(", ")})`;
  const declared = arrayAt(
    dialect,
    dialect.name === "sqlite" ? `r."categories"` : `r."categories"::jsonb`,
    null,
    "n",
  );
  return [
    ...namedIn(dialect, `${events} AS e`, runtime, `e."payload"`).map(insert),
    // The whole person is restricted under `''`, which names no category.
    insert(`"category" FROM ${restrictions} WHERE "category" <> ''`),
    insert(`"category" FROM ${disclosures} WHERE TRUE`),
    insert(
      `${textOf(dialect, "n")} FROM ${recipients} AS r, ${declared.from} WHERE ${declared.where} AND ${isKind(dialect, "n", "text")}`,
    ),
    // A count of every category is kept under `''`.
    insert(`"category" FROM ${forgottenRecipients} WHERE "category" <> ''`),
    ...namedInLedger(dialect, forgetLedger).map(insert),
  ];
};
