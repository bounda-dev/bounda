import type {
  EventTypeMarks,
  MarksOfArgs,
  RecordedPersonalMarks,
  StoredEventTypeMarks,
} from "../storage/event-store.ts";
import type { SqlDialect } from "./dialect.ts";
import { type InsertStatement, MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";
import { codePointOrder } from "./order.ts";
import type { SqlFragment } from "./query-builder.ts";

export interface EventMarksTableStatementArgs {
  readonly dialect: Pick<SqlDialect, "name">;
  /**
   * Already quoted.
   */
  readonly table: string;
}

export interface EventMarksTableStatementFunction {
  (args: EventMarksTableStatementArgs): string;
}

/**
 * The statement that creates the table of the marks event types had, `EventStore.marksOf` reads:
 * one row per aggregate type, event type and fingerprint, numbered in the order they were first
 * recorded.
 */
export const eventMarksTableStatement: EventMarksTableStatementFunction = ({ dialect, table }) =>
  dialect.name === "sqlite"
    ? `CREATE TABLE IF NOT EXISTS ${table} (
    "aggregate_type" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "marks" TEXT,
    "seq" INTEGER PRIMARY KEY AUTOINCREMENT,
    "first_seen_at" TEXT NOT NULL,
    UNIQUE ("aggregate_type", "type", "fingerprint")
  )`
    : `CREATE TABLE IF NOT EXISTS ${table} (
    "aggregate_type" text NOT NULL,
    "type" text NOT NULL,
    "fingerprint" text NOT NULL,
    "marks" jsonb,
    "seq" BIGSERIAL NOT NULL,
    "first_seen_at" text NOT NULL,
    PRIMARY KEY ("aggregate_type", "type", "fingerprint")
  )`;

export interface RecordMarksStatementsArgs {
  readonly dialect: Pick<SqlDialect, "placeholder" | "encode">;
  /**
   * Already quoted.
   */
  readonly table: string;
  readonly marks: readonly EventTypeMarks[];
  readonly at: string;
}

export interface RecordMarksStatementsFunction {
  (args: RecordMarksStatementsArgs): readonly InsertStatement[];
}

const PARAMETERS_PER_SET = 5;

const SETS_PER_INSERT = Math.floor(MAX_PARAMETERS_PER_STATEMENT / PARAMETERS_PER_SET);

export interface MarkSetsInOrderFunction {
  (marks: readonly EventTypeMarks[]): readonly EventTypeMarks[];
}

/**
 * Each set once, the first given of those that share an aggregate type, type and fingerprint, in
 * the order `recordMarks` records them: one every writer shares, so two that record the same new
 * sets wait on each other instead of deadlocking.
 */
export const markSetsInOrder: MarkSetsInOrderFunction = (marks) => {
  const sets = new Map<string, EventTypeMarks>();
  for (const set of marks) {
    const key = JSON.stringify([set.aggregateType, set.type, set.fingerprint]);
    if (!sets.has(key)) sets.set(key, set);
  }
  return [...sets.values()].sort(
    (a, b) =>
      codePointOrder(a.aggregateType, b.aggregateType) ||
      codePointOrder(a.type, b.type) ||
      codePointOrder(a.fingerprint, b.fingerprint),
  );
};

/**
 * The statements that record each set of `marks` its aggregate type, type and fingerprint have
 * none for yet, leaving one already there as it is, run in one transaction.
 */
export const recordMarksStatements: RecordMarksStatementsFunction = ({
  dialect,
  table,
  marks,
  at,
}) => {
  const sets = markSetsInOrder(marks);
  const statements: InsertStatement[] = [];
  for (let start = 0; start < sets.length; start += SETS_PER_INSERT) {
    const slice = sets.slice(start, start + SETS_PER_INSERT);
    const rows = slice.map((_, row) => {
      const first = row * PARAMETERS_PER_SET + 1;
      return `(${Array.from({ length: PARAMETERS_PER_SET }, (_, index) => dialect.placeholder(first + index)).join(", ")})`;
    });
    statements.push({
      sql: `INSERT INTO ${table} ("aggregate_type", "type", "fingerprint", "marks", "first_seen_at") VALUES ${rows.join(", ")} ON CONFLICT ("aggregate_type", "type", "fingerprint") DO NOTHING`,
      params: slice.flatMap(({ aggregateType, type, fingerprint, marks: set }) => [
        aggregateType,
        type,
        fingerprint,
        dialect.encode("json", set),
        at,
      ]),
    });
  }
  return statements;
};

export interface SelectMarksStatementArgs {
  readonly dialect: Pick<SqlDialect, "placeholder">;
  /**
   * Already quoted.
   */
  readonly table: string;
  /**
   * The type whose sets to read; every type's when left out.
   */
  readonly of?: MarksOfArgs | undefined;
}

export interface SelectMarksStatementFunction {
  (args: SelectMarksStatementArgs): SqlFragment;
}

/**
 * The statement that reads every set of marks of one type, or of every type, in the order they
 * were first recorded, each row one `marksOfRow` decodes.
 */
export const selectMarksStatement: SelectMarksStatementFunction = ({ dialect, table, of }) => {
  const columns = `SELECT "aggregate_type", "type", "fingerprint", "marks", "first_seen_at" FROM ${table}`;
  return of === undefined
    ? { sql: `${columns} ORDER BY "seq"`, params: [] }
    : {
        sql: `${columns} WHERE "aggregate_type" = ${dialect.placeholder(1)} AND "type" = ${dialect.placeholder(2)} ORDER BY "seq"`,
        params: [of.aggregateType, of.type],
      };
};

export interface MarksOfRowFunction {
  (row: Readonly<Record<string, unknown>>): StoredEventTypeMarks;
}

/**
 * A set of marks as `selectMarksStatement` reads it.
 */
export const marksOfRow: MarksOfRowFunction = (row) => ({
  aggregateType: String(row.aggregate_type),
  type: String(row.type),
  fingerprint: String(row.fingerprint),
  marks:
    row.marks === null || row.marks === undefined
      ? null
      : ((typeof row.marks === "string"
          ? JSON.parse(row.marks)
          : row.marks) as RecordedPersonalMarks),
  firstSeenAt: String(row.first_seen_at),
});
