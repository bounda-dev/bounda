import { adapterStoreOf } from "../../kernel/personal-data/forget-ledger.ts";
import { DEFAULT_TENANT } from "../../kernel/personal-data/tenant-keys.ts";
import { endedMovesOf } from "../storage/ended-moves.ts";
import {
  type ForgetLedger,
  type ForgetLedgerEntry,
  type ForgetLedgerMark,
  forgottenReasonOf,
  LANDED_PER_MS,
  type LandedForgetLedgerEntry,
  type LedgerOutcome,
  type LedgerReached,
  type LedgerRedaction,
  type LedgerRestriction,
  ledgerAppliedAgainOf,
  ledgerDisclosureOf,
} from "../storage/forget-ledger.ts";
import { keyOriginsOf } from "../storage/key-origins.ts";
import type { SqlDatabase } from "./database.ts";
import type { SqlDialect } from "./dialect.ts";
import { quoteIdentifier } from "./identifiers.ts";
import type { LatestSchema } from "./migrations.ts";
import { byteOrder, codePointOrder } from "./order.ts";
import { createSqlTenantFence, tenantFenceTableStatement } from "./tenant-fence.ts";

const COLUMNS = [
  "tenant",
  "event_id",
  "person",
  "forgotten_at",
  "reason",
  "fingerprints",
  "categories",
  "restriction",
  "actor",
  "redaction",
  "disclosure",
  "committed",
  "reached",
  "applied_again",
  "ended_moves",
  "origins",
  "waits_for_lift",
  "outcome",
  "landed",
] as const;
// Within the hundred parameters a Durable Object's SQLite binds to one statement.
const ENTRIES_PER_INSERT = Math.floor(100 / COLUMNS.length);

const orderIndexStatement = (table: string): string =>
  `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`${table.slice(1, -1)}_order_idx`)} ON ${table} ("tenant", "forgotten_at", "event_id")`;

const landedIndexStatement = (table: string): string =>
  `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`${table.slice(1, -1)}_landed_idx`)} ON ${table} ("tenant", "landed", "event_id")`;

export interface ForgetLedgerPersonIndexStatementFunction {
  (table: string): string;
}

/**
 * The seventeenth version: an index by tenant and person, in the ledger's order, on the ledger's
 * own `table`, quoted, which a read of one person's entries goes by.
 */
export const forgetLedgerPersonIndexStatement: ForgetLedgerPersonIndexStatementFunction = (table) =>
  `CREATE INDEX IF NOT EXISTS ${quoteIdentifier(`${table.slice(1, -1)}_person_idx`)} ON ${table} ("tenant", "person", "forgotten_at", "event_id")`;

// What a mark raised before the ledger kept the time reads as raised at.
const EPOCH = "1970-01-01T00:00:00.000Z";

// Every value raised under a mark, with each time it was raised, the times compared by code point;
// PostgreSQL names the key `key`, so a table created under another name and renamed reads as one
// created as it is.
const marksTableStatement = (
  marks: string,
  dialect: Pick<SqlDialect, "name">,
  key: string,
  later = "",
): string =>
  `CREATE TABLE IF NOT EXISTS ${marks} (
    "tenant" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" BIGINT NOT NULL,
    "raised_at" TEXT${byteOrder(dialect)} NOT NULL DEFAULT '${EPOCH}',${later}
    ${dialect.name === "postgresql" ? `CONSTRAINT ${quoteIdentifier(key)} ` : ""}PRIMARY KEY ("tenant", "name", "value", "raised_at")
  )`;

// What the twenty-first version adds to each mark.
const MARK_ENDED_COLUMNS = [`"ended" BIGINT`, `"ended_own" INTEGER`];

const marksKeyOf = (marks: string): string => `${marks.slice(1, -1)}_pkey`;

export interface ForgetLedgerStatementsFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): readonly string[];
}

/**
 * The ledger's table as its first version created it, `table` already quoted, the ordering columns
 * compared by code point.
 */
export const forgetLedgerStatements: ForgetLedgerStatementsFunction = (table, dialect) => {
  const ordered = byteOrder(dialect);
  return [
    `CREATE TABLE IF NOT EXISTS ${table} (
    "tenant" TEXT NOT NULL,
    "event_id" TEXT${ordered} NOT NULL,
    "person" TEXT NOT NULL,
    "forgotten_at" TEXT${ordered} NOT NULL,
    PRIMARY KEY ("tenant", "event_id")
  )`,
    orderIndexStatement(table),
  ];
};

export interface ForgetLedgerLatestSchemaFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): LatestSchema;
}

/**
 * The ledger's tables beside its own `table`, quoted, as its last version leaves them.
 */
export const forgetLedgerLatestSchema: ForgetLedgerLatestSchemaFunction = (table, dialect) => {
  const ordered = byteOrder(dialect);
  return {
    tables: [
      table,
      forgetLedgerMarksTableFor(table),
      forgetLedgerFenceTableFor(table),
      forgetLedgerLandingTableFor(table),
    ],
    statements: [
      `CREATE TABLE IF NOT EXISTS ${table} (
    "tenant" TEXT NOT NULL,
    "event_id" TEXT${ordered} NOT NULL,
    "person" TEXT NOT NULL,
    "forgotten_at" TEXT${ordered} NOT NULL,
    "reason" TEXT NOT NULL DEFAULT 'requested',
    "fingerprints" TEXT,
    "categories" TEXT,
    "restriction" TEXT,
    "redaction" TEXT,
    "disclosure" TEXT,
    "committed" INTEGER NOT NULL DEFAULT 1,
    "reached" TEXT,
    "landed" BIGINT NOT NULL DEFAULT 0,
    "applied_again" TEXT,
    "actor" TEXT,
    "ended_moves" TEXT,
    "waits_for_lift" INTEGER,
    "outcome" TEXT,
    "origins" TEXT,
    PRIMARY KEY ("tenant", "event_id")
  )`,
      orderIndexStatement(table),
      landedIndexStatement(table),
      forgetLedgerPersonIndexStatement(table),
      marksTableStatement(
        forgetLedgerMarksTableFor(table),
        dialect,
        marksKeyOf(forgetLedgerMarksTableFor(table)),
        MARK_ENDED_COLUMNS.map((column) => `\n    ${column},`).join(""),
      ),
      forgetLedgerFenceStatement(table),
      landingTableStatement(table),
    ],
  };
};

export interface ForgetLedgerMarksTableForFunction {
  (table: string): string;
}

/**
 * The table of the ledger's marks, beside the ledger's own `table`, both quoted.
 */
export const forgetLedgerMarksTableFor: ForgetLedgerMarksTableForFunction = (table) =>
  quoteIdentifier(`${table.slice(1, -1)}_marks`);

export interface ForgetLedgerMarksStatementFunction {
  (table: string): string;
}

/**
 * The table of the ledger's marks, one row per tenant and name, beside the ledger's own `table`,
 * quoted: the second migration of the ledger's scope.
 */
export const forgetLedgerMarksStatement: ForgetLedgerMarksStatementFunction = (table) =>
  `CREATE TABLE IF NOT EXISTS ${forgetLedgerMarksTableFor(table)} (
    "tenant" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" BIGINT NOT NULL,
    PRIMARY KEY ("tenant", "name")
  )`;

export interface ForgetLedgerMarkTimeStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The twelfth version: each mark keeps when its value was first raised, beside the ledger's own
 * `table`, quoted. A mark raised before reads as raised at the epoch.
 */
export const forgetLedgerMarkTimeStatement: ForgetLedgerMarkTimeStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${forgetLedgerMarksTableFor(table)} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"raised_at" TEXT NOT NULL DEFAULT '${EPOCH}'`;

export interface ForgetLedgerMarkEndedStatementsFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): readonly string[];
}

/**
 * The twenty-first version: a mark of how far a walk of personal data went keeps what it ended,
 * beside the ledger's own `table`, quoted. A mark raised before says nothing of it.
 */
export const forgetLedgerMarkEndedStatements: ForgetLedgerMarkEndedStatementsFunction = (
  table,
  { name },
) =>
  MARK_ENDED_COLUMNS.map(
    (column) =>
      `ALTER TABLE ${forgetLedgerMarksTableFor(table)} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}${column}`,
  );

export interface ForgetLedgerFenceTableForFunction {
  (table: string): string;
}

/**
 * The table of the ledger's fences, one row per tenant fenced, beside the ledger's own `table`,
 * both quoted.
 */
export const forgetLedgerFenceTableFor: ForgetLedgerFenceTableForFunction = (table) =>
  quoteIdentifier(`${table.slice(1, -1)}_fence`);

export interface ForgetLedgerFenceStatementFunction {
  (table: string): string;
}

/**
 * The eighth version: the table of the ledger's fences, beside the ledger's own `table`, quoted.
 */
export const forgetLedgerFenceStatement: ForgetLedgerFenceStatementFunction = (table) =>
  tenantFenceTableStatement(forgetLedgerFenceTableFor(table));

export interface ForgetLedgerLandingTableForFunction {
  (table: string): string;
}

/**
 * The table of the last landing the ledger gave each tenant's writes, beside the ledger's own
 * `table`, both quoted.
 */
export const forgetLedgerLandingTableFor: ForgetLedgerLandingTableForFunction = (table) =>
  quoteIdentifier(`${table.slice(1, -1)}_landing`);

const landingTableStatement = (table: string): string =>
  `CREATE TABLE IF NOT EXISTS ${forgetLedgerLandingTableFor(table)} (
    "tenant" TEXT NOT NULL PRIMARY KEY,
    "landed" BIGINT NOT NULL
  )`;

export interface ForgetLedgerLandedStatementsFunction {
  (
    table: string,
    dialect: Pick<SqlDialect, "name">,
    columns: { readonly landed: boolean },
  ): readonly string[];
}

/**
 * The fourteenth version: each entry keeps where the ledger took the write that left it as it
 * reads, beside a table of the last landing each tenant was given, and the marks keep every value
 * with each time it was raised. An entry written before landed before every later one; a mark
 * keeps the value and time it held. `columns.landed` says the entries already have the column,
 * which SQLite cannot add only when missing.
 */
export const forgetLedgerLandedStatements: ForgetLedgerLandedStatementsFunction = (
  table,
  dialect,
  { landed },
) => {
  const marks = forgetLedgerMarksTableFor(table);
  const moved = quoteIdentifier(`${marks.slice(1, -1)}_v14`);
  return [
    ...(landed
      ? []
      : [
          `ALTER TABLE ${table} ADD COLUMN ${dialect.name === "postgresql" ? "IF NOT EXISTS " : ""}"landed" BIGINT NOT NULL DEFAULT 0`,
        ]),
    landedIndexStatement(table),
    landingTableStatement(table),
    marksTableStatement(moved, dialect, marksKeyOf(moved)),
    `INSERT INTO ${moved} ("tenant", "name", "value", "raised_at") SELECT "tenant", "name", "value", "raised_at" FROM ${marks}`,
    `DROP TABLE ${marks}`,
    `ALTER TABLE ${moved} RENAME TO ${marks}`,
    ...(dialect.name === "postgresql"
      ? [
          `ALTER TABLE ${marks} RENAME CONSTRAINT ${quoteIdentifier(marksKeyOf(moved))} TO ${quoteIdentifier(marksKeyOf(marks))}`,
        ]
      : []),
  ];
};

export interface ForgetLedgerDefaultTenantStatementsFunction {
  (table: string): readonly string[];
}

/**
 * The ninth version: what an app that names no tenant wrote under the empty name moves to
 * `DEFAULT_TENANT`, the id every other store keys it by. Where both hold a row, the entry and the
 * higher mark are kept once, and of two fences the forgotten one, or of the same state the earlier.
 */
export const forgetLedgerDefaultTenantStatements: ForgetLedgerDefaultTenantStatementsFunction = (
  table,
) => {
  const marks = forgetLedgerMarksTableFor(table);
  const fence = forgetLedgerFenceTableFor(table);
  const named = `'${DEFAULT_TENANT}'`;
  const legacyMark = `(SELECT "l"."value" FROM ${marks} AS "l" WHERE "l"."tenant" = '' AND "l"."name" = ${marks}."name")`;
  return [
    `DELETE FROM ${table} WHERE "tenant" = '' AND "event_id" IN (SELECT "event_id" FROM ${table} WHERE "tenant" = ${named})`,
    `UPDATE ${table} SET "tenant" = ${named} WHERE "tenant" = ''`,
    `UPDATE ${marks} SET "value" = ${legacyMark} WHERE "tenant" = ${named} AND "value" < ${legacyMark}`,
    `DELETE FROM ${marks} WHERE "tenant" = '' AND "name" IN (SELECT "name" FROM ${marks} WHERE "tenant" = ${named})`,
    `UPDATE ${marks} SET "tenant" = ${named} WHERE "tenant" = ''`,
    `DELETE FROM ${fence} WHERE "scope" = '' AND EXISTS (SELECT 1 FROM ${fence} AS "d" WHERE "d"."scope" = ${named} AND (CASE WHEN "d"."state" = ${fence}."state" THEN "d"."since" <= ${fence}."since" ELSE "d"."state" = 'forgotten' END))`,
    `DELETE FROM ${fence} WHERE "scope" = ${named} AND EXISTS (SELECT 1 FROM ${fence} AS "l" WHERE "l"."scope" = '')`,
    `UPDATE ${fence} SET "scope" = ${named}, "tenant" = ${named} WHERE "scope" = ''`,
  ];
};

export interface ForgetLedgerReasonStatementsFunction {
  (table: string): readonly string[];
}

/**
 * The third version: each entry keeps its reason and the keys it names. An entry written before
 * reads as a request that names none, which any key matches.
 */
export const forgetLedgerReasonStatements: ForgetLedgerReasonStatementsFunction = (table) => [
  `ALTER TABLE ${table} ADD COLUMN "reason" TEXT NOT NULL DEFAULT 'requested'`,
  `ALTER TABLE ${table} ADD COLUMN "fingerprints" TEXT`,
];

export interface CreateSqlForgetLedgerArgs {
  readonly db: SqlDatabase;
  /**
   * Already quoted.
   */
  readonly table: string;
  readonly dialect: Pick<SqlDialect, "placeholder" | "name">;
  readonly tenant: string;
  /**
   * The text hashed with the tenant into the advisory lock that puts the ledger's writes behind
   * its fence, for an engine whose transactions run side by side, as PostgreSQL's do.
   */
  readonly lockKey?: string;
  /**
   * Creates the table when missing; run before the first statement, and again after it fails.
   */
  readonly ensureSchema: () => Promise<void>;
  readonly close: () => Promise<void>;
  /**
   * The adapter the ledger belongs to: its kind and options tell the ledger's `storeId`, the one
   * an adapter of that kind with those options gives.
   */
  readonly adapter?: { readonly name: string; readonly options: unknown };
}

export interface CreateSqlForgetLedgerFunction {
  (args: CreateSqlForgetLedgerArgs): ForgetLedger;
}

export interface ForgetLedgerCategoriesStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The fourth version: the categories each forgetting was asked for, as a JSON array, `NULL` for
 * the person as a whole, which every entry written before was. SQLite has no `IF NOT EXISTS`
 * there, so its caller runs it only on a table without the column.
 */
export const forgetLedgerCategoriesStatement: ForgetLedgerCategoriesStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"categories" TEXT`;

export interface ForgetLedgerRestrictionStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The fifth version: the change of restrictions an entry records instead of a forgetting, as
 * JSON, `NULL` for a forgetting, which every entry written before was. SQLite has no
 * `IF NOT EXISTS` there, so its caller runs it only on a table without the column.
 */
export const forgetLedgerRestrictionStatement: ForgetLedgerRestrictionStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"restriction" TEXT`;

export interface ForgetLedgerActorStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The eighteenth version: who asked for the change of restrictions an entry records, `NULL` for
 * any other entry and for one written before, which reads as asked by nobody named. SQLite has no
 * `IF NOT EXISTS` there, so its caller runs it only on a table without the column.
 */
export const forgetLedgerActorStatement: ForgetLedgerActorStatementFunction = (table, { name }) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"actor" TEXT`;

export interface ForgetLedgerRedactionStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The sixth version: the redaction an entry records instead of a forgetting, as JSON, `NULL` for
 * anything else, which every entry written before was. SQLite has no `IF NOT EXISTS` there, so
 * its caller runs it only on a table without the column.
 */
export const forgetLedgerRedactionStatement: ForgetLedgerRedactionStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"redaction" TEXT`;

export interface ForgetLedgerDisclosureStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The seventh version: the disclosure an entry records instead of a forgetting, as JSON, `NULL`
 * for anything else, which every entry written before was. SQLite has no `IF NOT EXISTS` there,
 * so its caller runs it only on a table without the column.
 */
export const forgetLedgerDisclosureStatement: ForgetLedgerDisclosureStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"disclosure" TEXT`;

export interface ForgetLedgerCommittedStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The tenth version: whether an entry is an intention whose commit the stream has not copied yet,
 * `0`, or committed, `1`, which every entry written before reads as: the stream copied each one
 * whose forgetting committed, and a start of the version that wrote it committed again, as a
 * restore, any intention whose commit never came. SQLite has no `IF NOT EXISTS` there, so its
 * caller runs it only on a table without the column.
 */
export const forgetLedgerCommittedStatement: ForgetLedgerCommittedStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"committed" INTEGER NOT NULL DEFAULT 1`;

export interface ForgetLedgerReachedStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The eleventh version: where the database stood when an intention was written, as JSON, `NULL`
 * for an entry the stream wrote, which tells nothing, as every entry written before. SQLite has no
 * `IF NOT EXISTS` there, so its caller runs it only on a table without the column.
 */
export const forgetLedgerReachedStatement: ForgetLedgerReachedStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"reached" TEXT`;

export interface ForgetLedgerAppliedAgainStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The fourteenth version: the entry a record of a hand application applied, as JSON, `NULL` for
 * any other entry, which every entry written before was. SQLite has no `IF NOT EXISTS` there, so
 * its caller runs it only on a table without the column.
 */
export const forgetLedgerAppliedAgainStatement: ForgetLedgerAppliedAgainStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"applied_again" TEXT`;

export interface ForgetLedgerImplementationStatementFunction {
  (table: string): string;
}

/**
 * The nineteenth version: an entry of a disclosure written before disclosures kept the
 * implementation goes, as the storage's disclosures of then do, since nothing says which one it went
 * through. One that is no JSON object stays, and fails its read.
 */
export const forgetLedgerImplementationStatement: ForgetLedgerImplementationStatementFunction = (
  table,
) =>
  // A quote inside a JSON string is escaped, so only a key reads `"implementation":`.
  `DELETE FROM ${table} WHERE "disclosure" LIKE '{%}' AND "disclosure" NOT LIKE '%"implementation":%'`;

export interface ForgetLedgerEndedMovesStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The twentieth version: what moves had ended under the keys a forgetting names, as a JSON array,
 * `NULL` for an entry that names none, which every entry written before does.
 * SQLite has no `IF NOT EXISTS` there, so its caller runs it only on a table without the column.
 */
export const forgetLedgerEndedMovesStatement: ForgetLedgerEndedMovesStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"ended_moves" TEXT`;

export interface ForgetLedgerWaitsForLiftStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The twenty-second version: `1` on a forgetting that waits for a restriction to be lifted, `NULL`
 * on any other entry, which every entry written before reads as. SQLite has no `IF NOT EXISTS`
 * there, so its caller runs it only on a table without the column.
 */
export const forgetLedgerWaitsForLiftStatement: ForgetLedgerWaitsForLiftStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"waits_for_lift" INTEGER`;

export interface ForgetLedgerOutcomeStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The twenty-third version: what a forgetting forgot and kept, as JSON, `NULL` on an intention, on
 * any other entry and on every entry written before. SQLite has no `IF NOT EXISTS` there, so its
 * caller runs it only on a table without the column.
 */
export const forgetLedgerOutcomeStatement: ForgetLedgerOutcomeStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"outcome" TEXT`;

export interface ForgetLedgerOriginsStatementFunction {
  (table: string, dialect: Pick<SqlDialect, "name">): string;
}

/**
 * The twenty-fourth version: where what the keys a forgetting names sealed was before, as a JSON
 * array, `NULL` for an entry that names none, which every entry written before does. SQLite has no
 * `IF NOT EXISTS` there, so its caller runs it only on a table without the column.
 */
export const forgetLedgerOriginsStatement: ForgetLedgerOriginsStatementFunction = (
  table,
  { name },
) =>
  `ALTER TABLE ${table} ADD COLUMN ${name === "postgresql" ? "IF NOT EXISTS " : ""}"origins" TEXT`;

// One entry per event, committed when any of its appends is, with the change of restrictions the
// first of those names: an upsert that meets one event twice in a statement fails on PostgreSQL.
const onePerEvent = (entries: readonly ForgetLedgerEntry[]): readonly ForgetLedgerEntry[] => {
  const byEvent = new Map<string, ForgetLedgerEntry>();
  for (const entry of entries) {
    const kept = byEvent.get(entry.eventId);
    if (kept === undefined) byEvent.set(entry.eventId, entry);
    else if (entry.committed !== false && kept.committed === false) {
      const { committed: _, ...committed } = kept;
      byEvent.set(entry.eventId, {
        ...committed,
        ...(entry.restriction === undefined ? {} : { restriction: entry.restriction }),
        ...(entry.outcome === undefined ? {} : { outcome: entry.outcome }),
      });
    }
  }
  return [...byEvent.values()];
};

const entryOf = (row: Record<string, unknown>): ForgetLedgerEntry => {
  const categories: unknown = JSON.parse(String(row.categories ?? null));
  const entry: ForgetLedgerEntry = {
    personId: String(row.person),
    categories: Array.isArray(categories) ? categories.map(String) : null,
    eventId: String(row.event_id),
    forgottenAt: String(row.forgotten_at),
    reason: forgottenReasonOf(row.reason),
  };
  const fingerprints: unknown = JSON.parse(String(row.fingerprints ?? null));
  const restriction = JSON.parse(String(row.restriction ?? null)) as LedgerRestriction | null;
  const redaction = JSON.parse(String(row.redaction ?? null)) as LedgerRedaction | null;
  const stored: unknown = JSON.parse(String(row.disclosure ?? null));
  const disclosure = ledgerDisclosureOf(stored);
  if (stored !== null && disclosure === null) {
    throw new Error(
      `The forget ledger's entry ${String(row.event_id)} holds a disclosure it cannot read`,
    );
  }
  const reached = JSON.parse(String(row.reached ?? null)) as LedgerReached | null;
  const kept: unknown = JSON.parse(String(row.applied_again ?? null));
  const appliedAgain = ledgerAppliedAgainOf(kept);
  if (kept !== null && appliedAgain === null) {
    throw new Error(
      `The forget ledger's entry ${String(row.event_id)} records an application it cannot read`,
    );
  }
  const outcome = JSON.parse(String(row.outcome ?? null)) as LedgerOutcome | null;
  const endedMoves = endedMovesOf(JSON.parse(String(row.ended_moves ?? null)));
  const origins = keyOriginsOf(JSON.parse(String(row.origins ?? null)));
  return {
    ...entry,
    ...(Array.isArray(fingerprints) ? { fingerprints: fingerprints.map(String) } : {}),
    ...(restriction === null ? {} : { restriction }),
    ...(row.actor === null || row.actor === undefined ? {} : { actor: String(row.actor) }),
    ...(redaction === null ? {} : { redaction }),
    ...(disclosure === null ? {} : { disclosure }),
    ...(Number(row.committed) === 0 ? { committed: false as const } : {}),
    ...(reached === null ? {} : { reached }),
    ...(appliedAgain === null ? {} : { appliedAgain }),
    ...(endedMoves === null ? {} : { endedMoves }),
    ...(origins === null ? {} : { origins }),
    ...(Number(row.waits_for_lift ?? 0) === 1 ? { waitsForLift: true as const } : {}),
    ...(outcome === null ? {} : { outcome }),
  };
};

const SELECTED = `"event_id", "person", "forgotten_at", "reason", "fingerprints", "categories", "restriction", "actor", "redaction", "disclosure", "committed", "reached", "applied_again", "ended_moves", "origins", "waits_for_lift", "outcome"`;

// Highest first, each value's earliest time first, as a ledger hands its marks out.
const byMarkValue = (a: ForgetLedgerMark, b: ForgetLedgerMark): number =>
  b.value - a.value || codePointOrder(a.raisedAt, b.raisedAt);

/**
 * The forget ledger of SQLite and PostgreSQL alike, in a table of its own that holds every
 * tenant's entries.
 */
export const createSqlForgetLedger: CreateSqlForgetLedgerFunction = ({
  db,
  table,
  dialect,
  tenant,
  lockKey,
  ensureSchema,
  close,
  adapter,
}) => {
  const p = dialect.placeholder;
  const storeId = adapter === undefined ? undefined : adapterStoreOf(adapter);
  const marks = forgetLedgerMarksTableFor(table);
  const landing = forgetLedgerLandingTableFor(table);
  const greatest = dialect.name === "postgresql" ? "GREATEST" : "MAX";
  const fence = createSqlTenantFence({
    table: forgetLedgerFenceTableFor(table),
    dialect,
    ...(lockKey === undefined ? {} : { lock: [lockKey, tenant] as const }),
    scope: tenant,
  });
  const fenced = fence.guard(db);
  const fenceStore = fence.store(db);
  let ready: Promise<void> | undefined;
  const prepared = (): Promise<void> => {
    ready ??= ensureSchema().catch((error: unknown) => {
      ready = undefined;
      throw error;
    });
    return ready;
  };
  return {
    ...(storeId === undefined ? {} : { storeId }),
    append: async (entries, { landedAfter = 0 } = {}) => {
      await prepared();
      const appended = onePerEvent(entries);
      await fenced.write(async (tx) => {
        if (appended.length === 0) return;
        // The tenant's row is held until the write commits: of two appends at once, the second
        // lands past every entry the first wrote, and commits after it. Past the entries too, as
        // a table copied from another store holds without its row.
        const highest = `(SELECT COALESCE(MAX("landed"), 0) FROM ${table} WHERE "tenant" = ${p(3)}) + ${p(4)}`;
        const [reserved] = await tx.all(
          `INSERT INTO ${landing} ("tenant", "landed") VALUES (${p(1)}, ${greatest}(${p(2)}, ${highest})) ON CONFLICT ("tenant") DO UPDATE SET "landed" = ${greatest}(${landing}."landed" + ${p(5)}, EXCLUDED."landed") RETURNING "landed"`,
          [
            tenant,
            Math.max(Date.now() * LANDED_PER_MS, landedAfter + 1) + appended.length - 1,
            tenant,
            appended.length,
            appended.length,
          ],
        );
        const first = Number(reserved?.landed) - appended.length + 1;
        for (let start = 0; start < appended.length; start += ENTRIES_PER_INSERT) {
          const chunk = appended.slice(start, start + ENTRIES_PER_INSERT);
          const rows = chunk.map(
            (_, row) =>
              `(${COLUMNS.map((_, column) => p(row * COLUMNS.length + column + 1)).join(", ")})`,
          );
          await tx.run(
            `INSERT INTO ${table} (${COLUMNS.map((column) => `"${column}"`).join(", ")}) VALUES ${rows.join(", ")} ON CONFLICT ("tenant", "event_id") DO UPDATE SET "committed" = 1, "landed" = EXCLUDED."landed", "restriction" = COALESCE(EXCLUDED."restriction", ${table}."restriction"), "outcome" = COALESCE(EXCLUDED."outcome", ${table}."outcome") WHERE ${table}."committed" = 0 AND EXCLUDED."committed" = 1`,
            chunk.flatMap(
              (
                {
                  eventId,
                  personId,
                  forgottenAt,
                  reason,
                  fingerprints,
                  categories,
                  restriction,
                  actor,
                  redaction,
                  disclosure,
                  committed,
                  reached,
                  appliedAgain,
                  endedMoves,
                  origins,
                  waitsForLift,
                  outcome,
                },
                row,
              ) => [
                tenant,
                eventId,
                personId,
                forgottenAt,
                reason,
                fingerprints === undefined ? null : JSON.stringify(fingerprints),
                categories === null ? null : JSON.stringify(categories),
                restriction === undefined ? null : JSON.stringify(restriction),
                actor ?? null,
                redaction === undefined ? null : JSON.stringify(redaction),
                disclosure === undefined ? null : JSON.stringify(disclosure),
                committed === false ? 0 : 1,
                reached === undefined ? null : JSON.stringify(reached),
                appliedAgain === undefined
                  ? null
                  : JSON.stringify({
                      eventId: appliedAgain.eventId,
                      forgottenAt: appliedAgain.forgottenAt,
                      ...(appliedAgain.committed === true ? { committed: true } : {}),
                    }),
                endedMoves === undefined ? null : JSON.stringify(endedMoves),
                origins === undefined ? null : JSON.stringify(origins),
                waitsForLift === true ? 1 : null,
                outcome === undefined ? null : JSON.stringify(outcome),
                first + start + row,
              ],
            ),
          );
        }
      });
    },
    read: async ({ after, personId, limit }) => {
      await prepared();
      const params: unknown[] = [];
      const bind = (value: unknown): string => p(params.push(value));
      const where = [
        `"tenant" = ${bind(tenant)}`,
        ...(personId === undefined ? [] : [`"person" = ${bind(personId)}`]),
        ...(after === undefined
          ? []
          : [
              `("forgotten_at", "event_id") > (${bind(after.forgottenAt)}, ${bind(after.eventId)})`,
            ]),
      ];
      const rows = await db.all(
        `SELECT ${SELECTED} FROM ${table} WHERE ${where.join(" AND ")} ORDER BY "forgotten_at", "event_id" LIMIT ${bind(limit)}`,
        params,
      );
      return rows.map(entryOf);
    },
    readLanded: async ({ after, limit }) => {
      await prepared();
      const rows =
        after === undefined
          ? await db.all(
              `SELECT ${SELECTED}, "landed" FROM ${table} WHERE "tenant" = ${p(1)} ORDER BY "landed", "event_id" LIMIT ${p(2)}`,
              [tenant, limit],
            )
          : await db.all(
              `SELECT ${SELECTED}, "landed" FROM ${table} WHERE "tenant" = ${p(1)} AND ("landed", "event_id") > (${p(2)}, ${p(3)}) ORDER BY "landed", "event_id" LIMIT ${p(4)}`,
              [tenant, after.landed, after.eventId, limit],
            );
      return rows.map(
        (row): LandedForgetLedgerEntry => ({ ...entryOf(row), landed: Number(row.landed) }),
      );
    },
    prune: async ({ before }) => {
      await prepared();
      return (
        await db.all(
          `DELETE FROM ${table} WHERE "tenant" = ${p(1)} AND "forgotten_at" < ${p(2)} RETURNING "event_id"`,
          [tenant, before],
        )
      ).length;
    },
    tenants: async () => {
      await prepared();
      const rows = await db.all(`SELECT DISTINCT "tenant" FROM ${table}`, []);
      return rows.map(({ tenant: held }) => String(held)).sort(codePointOrder);
    },
    readMark: async (name) => {
      await prepared();
      const rows = await db.all(
        `SELECT "value", "raised_at", "ended", "ended_own" FROM ${marks} WHERE "tenant" = ${p(1)} AND "name" = ${p(2)}`,
        [tenant, name],
      );
      return rows
        .map(
          (row): ForgetLedgerMark => ({
            value: Number(row.value),
            raisedAt: String(row.raised_at),
            ...(row.ended === null ? {} : { ended: Number(row.ended) }),
            ...(row.ended_own === null ? {} : { endedOwn: true }),
          }),
        )
        .sort(byMarkValue);
    },
    raiseMark: async (name, { value, raisedAt, ended = null, endedOwn }) => {
      await prepared();
      await fenced.run(
        `INSERT INTO ${marks} ("tenant", "name", "value", "raised_at", "ended", "ended_own") VALUES (${[1, 2, 3, 4, 5, 6].map(p).join(", ")}) ON CONFLICT ("tenant", "name", "value", "raised_at") DO UPDATE SET "ended" = NULL, "ended_own" = NULL WHERE ${marks}."ended" IS NOT NULL AND (${marks}."ended" <> COALESCE(excluded."ended", -1) OR COALESCE(${marks}."ended_own", 0) <> COALESCE(excluded."ended_own", 0))`,
        [tenant, name, value, raisedAt, ended, endedOwn === true ? 1 : null],
      );
    },
    pruneMarks: async (name, before) => {
      await prepared();
      await db.write(async (tx) => {
        const raised = await tx.all(
          `SELECT "value", "raised_at" FROM ${marks} WHERE "tenant" = ${p(1)} AND "name" = ${p(2)} AND "raised_at" < ${p(3)}`,
          [tenant, name, before],
        );
        const [highest] = raised
          .map((row) => ({ value: Number(row.value), raisedAt: String(row.raised_at) }))
          .sort(byMarkValue);
        if (highest === undefined) return;
        await tx.run(
          `DELETE FROM ${marks} WHERE "tenant" = ${p(1)} AND "name" = ${p(2)} AND "raised_at" < ${p(3)} AND NOT ("value" = ${p(4)} AND "raised_at" = ${p(5)})`,
          [tenant, name, before, highest.value, highest.raisedAt],
        );
      });
    },
    clear: async () => {
      await prepared();
      await db.run(`DELETE FROM ${table} WHERE "tenant" = ${p(1)}`, [tenant]);
      await db.run(`DELETE FROM ${marks} WHERE "tenant" = ${p(1)}`, [tenant]);
      return true;
    },
    fence: {
      read: async () => {
        await prepared();
        return fenceStore.read();
      },
      set: async (asked, options) => {
        await prepared();
        return fenceStore.set(asked, options);
      },
    },
    close,
  };
};
