import type {
  EventTypeMarks,
  EventTypeMarksKey,
  MarksOfArgs,
  RecordedPersonalMarks,
  RecordSealedArgs,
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
 * recorded, with the position `recordSealed` raised it to and whether a set recorded with it said
 * the type's module exported `begin`.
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
    "sealed_through" INTEGER,
    "begins" INTEGER NOT NULL DEFAULT 0,
    UNIQUE ("aggregate_type", "type", "fingerprint")
  )`
    : `CREATE TABLE IF NOT EXISTS ${table} (
    "aggregate_type" text NOT NULL,
    "type" text NOT NULL,
    "fingerprint" text NOT NULL,
    "marks" jsonb,
    "seq" BIGSERIAL NOT NULL,
    "first_seen_at" text NOT NULL,
    "sealed_through" bigint,
    "begins" boolean NOT NULL DEFAULT false,
    PRIMARY KEY ("aggregate_type", "type", "fingerprint")
  )`;

export interface RecordMarksStatementsArgs {
  readonly dialect: Pick<SqlDialect, "name" | "placeholder" | "encode">;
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
  <Set extends EventTypeMarksKey>(marks: readonly Set[]): readonly Set[];
}

/**
 * Each set once, the first given of those that share an aggregate type, type and fingerprint, in
 * the order `recordMarks` records them: one every writer shares, so two that record the same new
 * sets wait on each other instead of deadlocking.
 */
export const markSetsInOrder: MarkSetsInOrderFunction = <Set extends EventTypeMarksKey>(
  marks: readonly Set[],
) => {
  const sets = new Map<string, Set>();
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

export interface WidenedHoldsFunction {
  (
    recorded: RecordedPersonalMarks | null,
    given: RecordedPersonalMarks | null,
  ): RecordedPersonalMarks | null;
}

// The marks recorded, their `holds` taking those of the marks given it lacks, in code-point order;
// `null` when that changes nothing, or when the marks recorded have no `holds` to widen.
export const widenedHolds: WidenedHoldsFunction = (recorded, given) => {
  if (recorded?.holds === undefined || given?.holds === undefined) return null;
  const held = new Set(recorded.holds);
  if (given.holds.every((field) => held.has(field))) return null;
  return { ...recorded, holds: [...new Set([...held, ...given.holds])].sort(codePointOrder) };
};

// Widens the `holds` of a set recorded with them by those of the set given, in one statement, so
// two writers that widen it at once both land. `json_group_array` keeps the order of the rows it is
// given, and SQLite's comparison is by code point.
const widenHoldsStatement = (
  dialect: Pick<SqlDialect, "name" | "placeholder" | "encode">,
  table: string,
  { aggregateType, type, fingerprint }: EventTypeMarks,
  holdsGiven: readonly string[],
): InsertStatement => {
  const holds = dialect.encode("json", holdsGiven);
  if (dialect.name === "sqlite") {
    const recorded = `json_each(${table}."marks", '$.holds')`;
    return {
      sql: `UPDATE ${table} SET "marks" = json_set("marks", '$.holds', json((SELECT json_group_array("value") FROM (SELECT "value" FROM ${recorded} UNION SELECT "value" FROM json_each(?) ORDER BY 1)))) WHERE "aggregate_type" = ? AND "type" = ? AND "fingerprint" = ? AND json_type("marks", '$.holds') = 'array' AND EXISTS (SELECT 1 FROM json_each(?) AS "given" WHERE "given"."value" NOT IN (SELECT "value" FROM ${recorded}))`,
      params: [holds, aggregateType, type, fingerprint, holds],
    };
  }
  const [givenType, givenKind, givenFingerprint, given] = [1, 2, 3, 4].map(dialect.placeholder);
  return {
    sql: `UPDATE ${table} SET "marks" = jsonb_set("marks", '{holds}', (SELECT jsonb_agg("held" ORDER BY "held" COLLATE "C") FROM (SELECT jsonb_array_elements_text(${table}."marks"->'holds') AS "held" UNION SELECT jsonb_array_elements_text(${given}::jsonb)) AS "widened")) WHERE "aggregate_type" = ${givenType} AND "type" = ${givenKind} AND "fingerprint" = ${givenFingerprint} AND jsonb_typeof("marks"->'holds') = 'array' AND NOT ("marks"->'holds' @> ${given}::jsonb)`,
    params: [aggregateType, type, fingerprint, holds],
  };
};

/**
 * The statements that record each set of `marks` its aggregate type, type and fingerprint have
 * none for yet, leaving one already there as it is but for `begins`, which a set given with it
 * raises, and `holds`, which a set given with fields it lacks widens, an update that finds nothing
 * to change writing nothing: run in one transaction.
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
    const rows = slice.map((set, row) => {
      const first = row * PARAMETERS_PER_SET + 1;
      return `(${Array.from({ length: PARAMETERS_PER_SET }, (_, index) => dialect.placeholder(first + index)).join(", ")}, ${set.begins === true ? "TRUE" : "FALSE"})`;
    });
    statements.push({
      sql: `INSERT INTO ${table} ("aggregate_type", "type", "fingerprint", "marks", "first_seen_at", "begins") VALUES ${rows.join(", ")} ON CONFLICT ("aggregate_type", "type", "fingerprint") DO NOTHING`,
      params: slice.flatMap(({ aggregateType, type, fingerprint, marks: set }) => [
        aggregateType,
        type,
        fingerprint,
        dialect.encode("json", set),
        at,
      ]),
    });
  }
  // Each row's updates together, in the sets' order, so every writer locks the rows in that order.
  for (const set of sets) {
    const { aggregateType, type, fingerprint, begins, marks: given } = set;
    if (begins === true) {
      statements.push({
        sql: `UPDATE ${table} SET "begins" = TRUE WHERE "aggregate_type" = ${dialect.placeholder(1)} AND "type" = ${dialect.placeholder(2)} AND "fingerprint" = ${dialect.placeholder(3)} AND NOT "begins"`,
        params: [aggregateType, type, fingerprint],
      });
    }
    if (given?.holds !== undefined) {
      statements.push(widenHoldsStatement(dialect, table, set, given.holds));
    }
  }
  return statements;
};

export interface RecordSealedStatementsArgs {
  readonly dialect: Pick<SqlDialect, "placeholder">;
  /**
   * Already quoted.
   */
  readonly table: string;
  readonly sets: readonly EventTypeMarksKey[];
  readonly through: number;
}

export interface RecordSealedStatementsFunction {
  (args: RecordSealedStatementsArgs): readonly InsertStatement[];
}

/**
 * The given sets of each type, the types in the order `recordMarks` writes them.
 */
const byType = (sets: readonly EventTypeMarksKey[]) => {
  const types = new Map<string, { aggregateType: string; type: string; fingerprints: string[] }>();
  for (const { aggregateType, type, fingerprint } of markSetsInOrder(sets)) {
    const key = JSON.stringify([aggregateType, type]);
    const held = types.get(key) ?? { aggregateType, type, fingerprints: [] };
    types.set(key, { ...held, fingerprints: [...held.fingerprints, fingerprint] });
  }
  return [...types.values()];
};

/**
 * The statements `EventStore.recordSealed` runs in one transaction, two for each type, in the
 * order `recordMarks` writes them, so two writers lock the rows alike: the first raises the sets
 * given, the second clears the type's other sets sealed no further, once one given is recorded.
 */
export const recordSealedStatements: RecordSealedStatementsFunction = ({
  dialect,
  table,
  sets,
  through,
}) => {
  const statements: InsertStatement[] = [];
  for (const { aggregateType, type, fingerprints } of byType(sets)) {
    let next = 0;
    const take = (count: number): string[] =>
      Array.from({ length: count }, () => {
        next += 1;
        return dialect.placeholder(next);
      });
    const [raised, raisedType, raisedKind] = take(3);
    const raisedSets = take(fingerprints.length).join(", ");
    const [raisedBelow] = take(1);
    statements.push({
      sql: `UPDATE ${table} SET "sealed_through" = ${raised} WHERE "aggregate_type" = ${raisedType} AND "type" = ${raisedKind} AND "fingerprint" IN (${raisedSets}) AND ("sealed_through" IS NULL OR "sealed_through" < ${raisedBelow})`,
      params: [through, aggregateType, type, ...fingerprints, through],
    });
    next = 0;
    const [clearedType, clearedKind] = take(2);
    const others = take(fingerprints.length).join(", ");
    const [cleared, ownType, ownKind] = take(3);
    const own = take(fingerprints.length).join(", ");
    statements.push({
      sql: `UPDATE ${table} SET "sealed_through" = NULL WHERE "aggregate_type" = ${clearedType} AND "type" = ${clearedKind} AND "fingerprint" NOT IN (${others}) AND "sealed_through" <= ${cleared} AND EXISTS (SELECT 1 FROM ${table} AS "own" WHERE "own"."aggregate_type" = ${ownType} AND "own"."type" = ${ownKind} AND "own"."fingerprint" IN (${own}))`,
      params: [aggregateType, type, ...fingerprints, through, aggregateType, type, ...fingerprints],
    });
  }
  return statements;
};

export interface SealedSet extends EventTypeMarksKey {
  readonly sealedThrough: number | null;
}

export interface WithSealedFunction {
  <Set extends SealedSet>(stored: readonly Set[], args: RecordSealedArgs): readonly Set[];
}

/**
 * The sets as `recordSealedStatements` leaves them, for a store that keeps them in memory.
 */
export const withSealed: WithSealedFunction = <Set extends SealedSet>(
  stored: readonly Set[],
  { sets, through }: RecordSealedArgs,
) =>
  byType(sets).reduce((held, { aggregateType, type, fingerprints }) => {
    const ofType = (set: Set): boolean => set.aggregateType === aggregateType && set.type === type;
    const recorded = held.some((set) => ofType(set) && fingerprints.includes(set.fingerprint));
    return held.map((set) => {
      if (!ofType(set) || !recorded) return set;
      if (fingerprints.includes(set.fingerprint)) {
        return set.sealedThrough === null || set.sealedThrough < through
          ? { ...set, sealedThrough: through }
          : set;
      }
      return set.sealedThrough !== null && set.sealedThrough <= through
        ? { ...set, sealedThrough: null }
        : set;
    });
  }, stored);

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
  const columns = `SELECT "aggregate_type", "type", "fingerprint", "marks", "first_seen_at", "sealed_through", "begins" FROM ${table}`;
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
    typeof row.marks === "string"
      ? (JSON.parse(row.marks) as RecordedPersonalMarks)
      : ((row.marks ?? null) as RecordedPersonalMarks | null),
  firstSeenAt: String(row.first_seen_at),
  sealedThrough:
    row.sealed_through === null || row.sealed_through === undefined
      ? null
      : Number(row.sealed_through),
  begins: Number(row.begins) !== 0,
});
