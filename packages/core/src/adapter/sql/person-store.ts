import type { RestrictionGround } from "../../modules/personal-data.ts";
import type { PersonStore, StoredPerson, StoredRestriction } from "../storage/person-store.ts";
import type { SqlDialect } from "./dialect.ts";
import { holdEndOf, holdOf, releasedBy as released } from "./hold.ts";
import { byteOrder } from "./order.ts";
import type { SqlExecutor } from "./sql-table.ts";

export interface CreateSqlPersonStoreArgs {
  readonly db: SqlExecutor;
  /**
   * Both already quoted.
   */
  readonly table: string;
  readonly restrictions: string;
  readonly dialect: Pick<SqlDialect, "placeholder" | "name">;
}

export interface CreateSqlPersonStoreFunction {
  (args: CreateSqlPersonStoreArgs): PersonStore;
}

const COLUMNS = `"person", "restricted_since", "last_active_at", "position", "forgotten_at", "held_until", "attempts"`;

// The predicate of the index the schemas create for `listIdle`, which a query must repeat for the
// index to serve it.
const IDLE = `"last_active_at" IS NOT NULL AND "forgotten_at" IS NULL AND "restricted_since" IS NULL`;

// The predicate of the index for `nextHoldEnd`.
const HELD = `${IDLE} AND "held_until" IS NOT NULL`;

const text = (value: unknown): string | null => (value === null ? null : String(value));

// The category of a restriction of the person as a whole, kept as text so the primary key holds it.
export const WHOLE_PERSON = "";

const storedRestriction = (row: Record<string, unknown>): StoredRestriction => ({
  ground: String(row.ground) as RestrictionGround,
  category: row.category === WHOLE_PERSON ? null : String(row.category),
  since: String(row.since),
  by: String(row.by),
});

const storedPerson = (row: Record<string, unknown>): StoredPerson => ({
  person: String(row.person),
  restrictedSince: text(row.restricted_since),
  lastActiveAt: text(row.last_active_at),
  position: Number(row.position),
  forgottenAt: text(row.forgotten_at),
  hold: holdOf(row),
});

/**
 * The person store of SQLite and PostgreSQL alike, on the SQL both speak. A restriction row is
 * added with `ON CONFLICT DO NOTHING` and removed by a `DELETE` of its key, so two writers racing
 * with one change write it once between them, and `record` only touches a row that records an
 * earlier position.
 */
export const createSqlPersonStore: CreateSqlPersonStoreFunction = ({
  db,
  table,
  restrictions,
  dialect,
}) => {
  const p = dialect.placeholder;
  const byCode = byteOrder(dialect);
  // Each placeholder its own value: SQLite's are positional.
  const oldest = (index: number): string =>
    `(SELECT MIN("since") FROM ${restrictions} WHERE "person" = ${p(index)})`;
  const added = async (
    person: string,
    ground: string,
    category: string,
    since: string,
    by: string,
  ): Promise<boolean> =>
    (
      await db.all(
        `INSERT INTO ${restrictions} ("person", "ground", "category", "since", "by") VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}, ${p(5)}) ON CONFLICT ("person", "ground", "category", "by") DO NOTHING RETURNING "person"`,
        [person, ground, category, since, by],
      )
    ).length === 1;
  return {
    get: async (person) => {
      const [row] = await db.all(`SELECT ${COLUMNS} FROM ${table} WHERE "person" = ${p(1)}`, [
        person,
      ]);
      return row === undefined ? null : storedPerson(row);
    },
    restrictions: async (person) =>
      (
        await db.all(
          `SELECT "ground", "category", "since", "by" FROM ${restrictions} WHERE "person" = ${p(1)} ORDER BY "since", "ground"${byCode}, "category"${byCode}, "by"${byCode}`,
          [person],
        )
      ).map(storedRestriction),
    scan: async ({ after, limit }) =>
      (
        await db.all(
          after === undefined
            ? `SELECT ${COLUMNS} FROM ${table} ORDER BY "person"${byCode} LIMIT ${p(1)}`
            : `SELECT ${COLUMNS} FROM ${table} WHERE "person"${byCode} > ${p(1)} ORDER BY "person"${byCode} LIMIT ${p(2)}`,
          after === undefined ? [limit] : [after, limit],
        )
      ).map(storedPerson),
    restrict: async (person, { ground, categories, since, by }) => {
      const at = since.toISOString();
      let changed = false;
      for (const category of categories ?? [WHOLE_PERSON]) {
        if (await added(person, ground, category, at, by)) changed = true;
      }
      if (changed) {
        await db.run(
          `INSERT INTO ${table} ("person", "restricted_since") VALUES (${p(1)}, ${oldest(2)}) ON CONFLICT ("person") DO UPDATE SET "restricted_since" = EXCLUDED."restricted_since"`,
          [person, person],
        );
      }
      return changed;
    },
    unrestrict: async (person, rows) => {
      const removed = new Set<RestrictionGround>();
      for (const { ground, category, by } of rows) {
        const gone = await db.all(
          `DELETE FROM ${restrictions} WHERE "person" = ${p(1)} AND "ground" = ${p(2)} AND "category" = ${p(3)} AND "by" = ${p(4)} RETURNING "ground"`,
          [person, ground, category ?? WHOLE_PERSON, by],
        );
        if (gone.length > 0) removed.add(ground);
      }
      if (removed.size === 0) return [];
      await db.run(
        `UPDATE ${table} SET "restricted_since" = ${oldest(1)} WHERE "person" = ${p(2)}`,
        [person, person],
      );
      return [...removed].sort();
    },
    record: async ({ person, position, lastActiveAt, forgottenAt }) => {
      await db.run(
        `INSERT INTO ${table} ("person", "position", "last_active_at", "forgotten_at") VALUES (${p(1)}, ${p(2)}, ${p(3)}, ${p(4)}) ON CONFLICT ("person") DO UPDATE SET "position" = EXCLUDED."position", "last_active_at" = COALESCE(EXCLUDED."last_active_at", ${table}."last_active_at"), "forgotten_at" = EXCLUDED."forgotten_at", "held_until" = NULL, "attempts" = 0 WHERE ${table}."position" < EXCLUDED."position"`,
        [person, position, lastActiveAt ?? null, forgottenAt],
      );
    },
    listIdle: async ({ activeBefore, releasedBy, limit }) => {
      const conditions = [IDLE];
      const values: unknown[] = [];
      if (activeBefore !== undefined) {
        values.push(activeBefore.toISOString());
        conditions.push(`"last_active_at" <= ${p(values.length)}`);
      }
      if (releasedBy !== undefined) {
        values.push(releasedBy.toISOString());
        conditions.push(released(p(values.length)));
      }
      values.push(limit);
      const rows = await db.all(
        `SELECT ${COLUMNS} FROM ${table} WHERE ${conditions.join(" AND ")} ORDER BY "last_active_at", "person" LIMIT ${p(values.length)}`,
        values,
      );
      return rows.map(storedPerson);
    },
    hold: async (person, lastActiveAt, { until, attempts }) => {
      await db.run(
        `UPDATE ${table} SET "held_until" = ${p(1)}, "attempts" = ${p(2)} WHERE "person" = ${p(3)} AND "last_active_at" = ${p(4)} AND "forgotten_at" IS NULL`,
        [until, attempts, person, lastActiveAt],
      );
    },
    nextHoldEnd: async (after) =>
      holdEndOf(
        await db.all(
          `SELECT MIN("held_until") AS "until" FROM ${table} WHERE ${HELD} AND "held_until" > ${p(1)}`,
          [after.toISOString()],
        ),
      ),
    countIdle: async ({ activeBefore }) => {
      const [row] = await db.all(
        `SELECT count(*) AS "count" FROM ${table} WHERE ${IDLE}${activeBefore === undefined ? "" : ` AND "last_active_at" <= ${p(1)}`}`,
        activeBefore === undefined ? [] : [activeBefore.toISOString()],
      );
      return Number(row?.count ?? 0);
    },
    releaseHolds: async () =>
      (
        await db.all(
          `UPDATE ${table} SET "held_until" = NULL, "attempts" = 0 WHERE "held_until" IS NOT NULL RETURNING "person"`,
          [],
        )
      ).length,
  };
};
