import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TENANT } from "../../kernel/personal-data/tenant-keys.ts";
import type { ForgetLedgerEntry, LedgerDisclosure } from "../storage/forget-ledger.ts";
import type { SqlDatabase, SqlTransaction } from "./database.ts";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import {
  createSqlForgetLedger,
  forgetLedgerActorStatement,
  forgetLedgerAppliedAgainStatement,
  forgetLedgerCategoriesStatement,
  forgetLedgerCommittedStatement,
  forgetLedgerDisclosureStatement,
  forgetLedgerEndedMovesStatement,
  forgetLedgerLandedStatements,
  forgetLedgerLatestSchema,
  forgetLedgerMarkTimeStatement,
  forgetLedgerOriginsStatement,
  forgetLedgerPersonIndexStatement,
  forgetLedgerReachedStatement,
  forgetLedgerReasonStatements,
  forgetLedgerRedactionStatement,
  forgetLedgerRestrictionStatement,
  forgetLedgerStatements,
} from "./forget-ledger.ts";

const recording = (rows: readonly Record<string, unknown>[] = []) => {
  const statements: (readonly [string, readonly unknown[]])[] = [];
  const db: SqlDatabase = {
    run: async (sql: string, params: readonly unknown[]) => {
      statements.push([sql, params]);
    },
    all: async (sql: string, params: readonly unknown[]) => {
      statements.push([sql, params]);
      // The last landing an append reserved, as the tenant's row holds it.
      return sql.includes(`RETURNING "landed"`) ? [{ landed: 1_000 }] : rows;
    },
    write: <T>(work: (tx: SqlTransaction) => Promise<T>): Promise<T> =>
      work({ run: db.run, all: db.all, raw: null }),
  };
  return { db, statements };
};

const entry = (index: number): ForgetLedgerEntry => ({
  personId: `c-${index}`,
  eventId: `e-${index}`,
  forgottenAt: "2026-01-01T00:00:00.000Z",
  categories: index % 2 === 0 ? null : ["profile"],
  reason: "requested",
  fingerprints: [`k-${index}`],
});

describe("the SQL forget ledger", () => {
  it("adds the column of what a hand application applied, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerAppliedAgainStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "applied_again" TEXT`,
    );
    expect(forgetLedgerAppliedAgainStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "applied_again" TEXT`,
    );
  });

  it("adds the column of what moves had ended, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerEndedMovesStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "ended_moves" TEXT`,
    );
    expect(forgetLedgerEndedMovesStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "ended_moves" TEXT`,
    );
  });

  it("adds the column of where values were before, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerOriginsStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "origins" TEXT`,
    );
    expect(forgetLedgerOriginsStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "origins" TEXT`,
    );
  });

  it("adds the actor column, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerActorStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "actor" TEXT`,
    );
    expect(forgetLedgerActorStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "actor" TEXT`,
    );
  });

  it("adds the restriction column, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerRestrictionStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "restriction" TEXT`,
    );
    expect(forgetLedgerRestrictionStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "restriction" TEXT`,
    );
  });

  it("adds the marks' time column, the epoch on every mark before, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerMarkTimeStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t_marks" ADD COLUMN IF NOT EXISTS "raised_at" TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'`,
    );
    expect(forgetLedgerMarkTimeStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t_marks" ADD COLUMN "raised_at" TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z'`,
    );
  });

  it("adds the redaction column, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerRedactionStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "redaction" TEXT`,
    );
    expect(forgetLedgerRedactionStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "redaction" TEXT`,
    );
  });

  it("adds the committed column, every row before reading as committed, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerCommittedStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "committed" INTEGER NOT NULL DEFAULT 1`,
    );
    expect(forgetLedgerCommittedStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "committed" INTEGER NOT NULL DEFAULT 1`,
    );
  });

  it("adds the reached column, empty on every row before, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerReachedStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "reached" TEXT`,
    );
    expect(forgetLedgerReachedStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "reached" TEXT`,
    );
  });

  it("orders by code unit in PostgreSQL, as SQLite does by default", () => {
    const [postgresTable] = forgetLedgerStatements(`"t_forget_ledger"`, postgresqlDialect);
    expect(postgresTable).toContain(`"event_id" TEXT COLLATE "C" NOT NULL`);
    expect(postgresTable).toContain(`"forgotten_at" TEXT COLLATE "C" NOT NULL`);
    const [sqliteTable, index] = forgetLedgerStatements(`"t_forget_ledger"`, sqliteDialect);
    expect(sqliteTable).not.toContain("COLLATE");
    const [postgresLatest] = forgetLedgerLatestSchema(
      `"t_forget_ledger"`,
      postgresqlDialect,
    ).statements;
    expect(postgresLatest).toContain(`"event_id" TEXT COLLATE "C" NOT NULL`);
    expect(postgresLatest).toContain(`"forgotten_at" TEXT COLLATE "C" NOT NULL`);
    const [sqliteLatest] = forgetLedgerLatestSchema(`"t_forget_ledger"`, sqliteDialect).statements;
    expect(sqliteLatest).not.toContain("COLLATE");
    expect(index).toBe(
      `CREATE INDEX IF NOT EXISTS "t_forget_ledger_order_idx" ON "t_forget_ledger" ("tenant", "forgotten_at", "event_id")`,
    );
  });

  it("indexes the entries by tenant and person in the ledger's order, in the seventeenth version and the latest", () => {
    const index = `CREATE INDEX IF NOT EXISTS "t_forget_ledger_person_idx" ON "t_forget_ledger" ("tenant", "person", "forgotten_at", "event_id")`;
    expect(forgetLedgerPersonIndexStatement(`"t_forget_ledger"`)).toBe(index);
    for (const dialect of [postgresqlDialect, sqliteDialect]) {
      expect(forgetLedgerLatestSchema(`"t_forget_ledger"`, dialect).statements).toContain(index);
    }
  });

  it("keeps every value of a mark with each time, the times by code unit and the key named on PostgreSQL", () => {
    const marksOf = (dialect: typeof postgresqlDialect | typeof sqliteDialect) =>
      forgetLedgerLatestSchema(`"t_forget_ledger"`, dialect).statements.find((statement) =>
        statement.includes(`"t_forget_ledger_marks"`),
      );
    expect(marksOf(postgresqlDialect)).toBe(`CREATE TABLE IF NOT EXISTS "t_forget_ledger_marks" (
    "tenant" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" BIGINT NOT NULL,
    "raised_at" TEXT COLLATE "C" NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
    "ended" BIGINT,
    "ended_own" INTEGER,
    CONSTRAINT "t_forget_ledger_marks_pkey" PRIMARY KEY ("tenant", "name", "value", "raised_at")
  )`);
    expect(marksOf(sqliteDialect)).toBe(`CREATE TABLE IF NOT EXISTS "t_forget_ledger_marks" (
    "tenant" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "value" BIGINT NOT NULL,
    "raised_at" TEXT NOT NULL DEFAULT '1970-01-01T00:00:00.000Z',
    "ended" BIGINT,
    "ended_own" INTEGER,
    PRIMARY KEY ("tenant", "name", "value", "raised_at")
  )`);
  });

  it("adds where each entry landed, the table of the last landing, and the marks keyed by value and time, in the fourteenth version", () => {
    const moved = `CREATE TABLE IF NOT EXISTS "t_marks_v14" (`;
    const rest = [
      `CREATE INDEX IF NOT EXISTS "t_landed_idx" ON "t" ("tenant", "landed", "event_id")`,
      `CREATE TABLE IF NOT EXISTS "t_landing" (
    "tenant" TEXT NOT NULL PRIMARY KEY,
    "landed" BIGINT NOT NULL
  )`,
    ];
    const postgresql = forgetLedgerLandedStatements(`"t"`, postgresqlDialect, { landed: false });
    expect(postgresql.slice(0, 3)).toEqual([
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "landed" BIGINT NOT NULL DEFAULT 0`,
      ...rest,
    ]);
    expect(postgresql[3]).toContain(moved);
    expect(postgresql[3]).toContain(`CONSTRAINT "t_marks_v14_pkey" PRIMARY KEY`);
    expect(postgresql.slice(4)).toEqual([
      `INSERT INTO "t_marks_v14" ("tenant", "name", "value", "raised_at") SELECT "tenant", "name", "value", "raised_at" FROM "t_marks"`,
      `DROP TABLE "t_marks"`,
      `ALTER TABLE "t_marks_v14" RENAME TO "t_marks"`,
      `ALTER TABLE "t_marks" RENAME CONSTRAINT "t_marks_v14_pkey" TO "t_marks_pkey"`,
    ]);
    const sqlite = forgetLedgerLandedStatements(`"t"`, sqliteDialect, { landed: false });
    expect(sqlite[0]).toBe(`ALTER TABLE "t" ADD COLUMN "landed" BIGINT NOT NULL DEFAULT 0`);
    expect(sqlite.at(-1)).toBe(`ALTER TABLE "t_marks_v14" RENAME TO "t_marks"`);
    expect(sqlite[3]).not.toContain("CONSTRAINT");
    // The column there already, SQLite adds nothing.
    expect(forgetLedgerLandedStatements(`"t"`, sqliteDialect, { landed: true })).toEqual(
      sqlite.slice(1),
    );
  });

  it("writes nothing for no entries but the fence it reads, and lands the first write of a tenant at the time it is written", async () => {
    const { db, statements } = recording();
    const ledger = createSqlForgetLedger({
      db,
      table: `"t"`,
      dialect: sqliteDialect,
      tenant: DEFAULT_TENANT,
      ensureSchema: async () => {},
      close: async () => {},
    });
    await ledger.append([]);
    expect(statements).toHaveLength(1);
    vi.useFakeTimers({ now: Date.parse("2026-01-01T00:00:00.000Z") });
    try {
      await ledger.append([entry(1), entry(2)]);
    } finally {
      vi.useRealTimers();
    }
    expect(statements[2]?.[0]).toContain(`VALUES (?, MAX(?, (SELECT COALESCE(MAX("landed"), 0)`);
    expect(statements[2]?.[1]).toEqual([
      DEFAULT_TENANT,
      Date.parse("2026-01-01T00:00:00.000Z") * 1_000 + 1,
      DEFAULT_TENANT,
      2,
      2,
    ]);
  });

  it("adds the reason, a request for the entries before it, and the keys, none recorded", () => {
    expect(forgetLedgerReasonStatements(`"t"`)).toEqual([
      `ALTER TABLE "t" ADD COLUMN "reason" TEXT NOT NULL DEFAULT 'requested'`,
      `ALTER TABLE "t" ADD COLUMN "fingerprints" TEXT`,
    ]);
  });

  it("adds the categories in a migration of their own, again harmlessly on PostgreSQL", () => {
    expect(forgetLedgerCategoriesStatement(`"t_forget_ledger"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t_forget_ledger" ADD COLUMN IF NOT EXISTS "categories" TEXT`,
    );
    expect(forgetLedgerCategoriesStatement(`"t_forget_ledger"`, sqliteDialect)).toBe(
      `ALTER TABLE "t_forget_ledger" ADD COLUMN "categories" TEXT`,
    );
  });

  it("inserts at most 5 entries a statement, each bound to its own numbered parameters and landed in turn", async () => {
    const { db, statements } = recording();
    const ledger = createSqlForgetLedger({
      db,
      table: `"t"`,
      dialect: postgresqlDialect,
      tenant: DEFAULT_TENANT,
      ensureSchema: async () => {},
      close: async () => {},
    });
    const { fingerprints: _, ...unrecorded } = entry(10);
    const redaction = {
      events: [
        { id: "e-0", aggregateType: "c", aggregateId: "c-11", type: "T", fields: ["email"] },
      ],
    };
    const disclosure: LedgerDisclosure = {
      port: "customer.mailer",
      implementation: "mailchimp",
      recipient: "Mailchimp",
      laws: {
        gdpr: {
          kind: "processor",
          transfer: {
            safeguard: "standard-contractual-clauses",
            article: "46(2)(c)",
            regime: "US",
            partialAdequacy: null,
          },
        },
      },
      country: "US",
      category: "contact",
    };
    await ledger.append([
      ...Array.from({ length: 7 }, (_, index) => entry(index)),
      {
        ...unrecorded,
        reason: "retention",
        actor: "ops-ana",
        restriction: {
          type: "ProcessingRestrictionLifted",
          payload: {
            personId: "c-10",
            grounds: ["legal-claims"],
            categories: null,
            lifts: [],
            restrictions: [],
          },
        },
      },
      { ...entry(11), redaction },
      {
        ...entry(12),
        disclosure,
        committed: false,
        reached: { position: 7, generation: 1 },
        appliedAgain: { eventId: "e-2", forgottenAt: "2025-12-01T00:00:00.000Z" },
        endedMoves: [
          { acceptedAt: "2025-11-01T00:00:00.000Z", category: "contact", records: ["e-0"] },
        ],
        origins: [{ category: "contact", field: "event:order.Placed:address", from: [null] }],
        waitsForLift: true,
        outcome: { forgotten: ["contact"], retained: ["orders"] },
      },
    ]);
    // The fence of the tenant first, in the same transaction, then the landings it reserves.
    expect(statements[0]?.[0]).toContain('FROM "t_fence" WHERE "scope" = $1');
    expect(statements).toHaveLength(4);
    const [, reserved, first, second] = statements;
    expect(reserved?.[0]).toBe(
      `INSERT INTO "t_landing" ("tenant", "landed") VALUES ($1, GREATEST($2, (SELECT COALESCE(MAX("landed"), 0) FROM "t" WHERE "tenant" = $3) + $4)) ON CONFLICT ("tenant") DO UPDATE SET "landed" = GREATEST("t_landing"."landed" + $5, EXCLUDED."landed") RETURNING "landed"`,
    );
    expect([reserved?.[1][0], reserved?.[1][2], reserved?.[1][3], reserved?.[1][4]]).toEqual([
      DEFAULT_TENANT,
      DEFAULT_TENANT,
      10,
      10,
    ]);
    expect(first?.[0]).toContain(
      `INSERT INTO "t" ("tenant", "event_id", "person", "forgotten_at", "reason", "fingerprints", "categories", "restriction", "actor", "redaction", "disclosure", "committed", "reached", "applied_again", "ended_moves", "origins", "waits_for_lift", "outcome", "landed") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19), ($20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38)`,
    );
    expect(first?.[0]).toContain(
      `($77, $78, $79, $80, $81, $82, $83, $84, $85, $86, $87, $88, $89, $90, $91, $92, $93, $94, $95) ON CONFLICT ("tenant", "event_id") DO UPDATE SET "committed" = 1, "landed" = EXCLUDED."landed", "restriction" = COALESCE(EXCLUDED."restriction", "t"."restriction"), "outcome" = COALESCE(EXCLUDED."outcome", "t"."outcome") WHERE "t"."committed" = 0 AND EXCLUDED."committed" = 1`,
    );
    expect(first?.[1]).toHaveLength(95);
    expect(first?.[1].slice(0, 38)).toEqual([
      DEFAULT_TENANT,
      "e-0",
      "c-0",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-0"]`,
      null,
      null,
      null,
      null,
      null,
      1,
      null,
      null,
      null,
      null,
      null,
      null,
      991,
      DEFAULT_TENANT,
      "e-1",
      "c-1",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-1"]`,
      `["profile"]`,
      null,
      null,
      null,
      null,
      1,
      null,
      null,
      null,
      null,
      null,
      null,
      992,
    ]);
    expect(second?.[0]).toContain(
      `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19), ($20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38), ($39, $40, $41, $42, $43, $44, $45, $46, $47, $48, $49, $50, $51, $52, $53, $54, $55, $56, $57), ($58, $59, $60, $61, $62, $63, $64, $65, $66, $67, $68, $69, $70, $71, $72, $73, $74, $75, $76), ($77, $78, $79, $80, $81, $82, $83, $84, $85, $86, $87, $88, $89, $90, $91, $92, $93, $94, $95) ON CONFLICT`,
    );
    expect(second?.[1]).toEqual([
      DEFAULT_TENANT,
      "e-5",
      "c-5",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-5"]`,
      `["profile"]`,
      null,
      null,
      null,
      null,
      1,
      null,
      null,
      null,
      null,
      null,
      null,
      996,
      DEFAULT_TENANT,
      "e-6",
      "c-6",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-6"]`,
      null,
      null,
      null,
      null,
      null,
      1,
      null,
      null,
      null,
      null,
      null,
      null,
      997,
      DEFAULT_TENANT,
      "e-10",
      "c-10",
      "2026-01-01T00:00:00.000Z",
      "retention",
      null,
      null,
      JSON.stringify({
        type: "ProcessingRestrictionLifted",
        payload: {
          personId: "c-10",
          grounds: ["legal-claims"],
          categories: null,
          lifts: [],
          restrictions: [],
        },
      }),
      "ops-ana",
      null,
      null,
      1,
      null,
      null,
      null,
      null,
      null,
      null,
      998,
      DEFAULT_TENANT,
      "e-11",
      "c-11",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-11"]`,
      `["profile"]`,
      null,
      null,
      JSON.stringify(redaction),
      null,
      1,
      null,
      null,
      null,
      null,
      null,
      null,
      999,
      DEFAULT_TENANT,
      "e-12",
      "c-12",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-12"]`,
      null,
      null,
      null,
      null,
      JSON.stringify(disclosure),
      0,
      JSON.stringify({ position: 7, generation: 1 }),
      JSON.stringify({ eventId: "e-2", forgottenAt: "2025-12-01T00:00:00.000Z" }),
      `[{"acceptedAt":"2025-11-01T00:00:00.000Z","category":"contact","records":["e-0"]}]`,
      `[{"category":"contact","field":"event:order.Placed:address","from":[null]}]`,
      1,
      `{"forgotten":["contact"],"retained":["orders"]}`,
      1_000,
    ]);
  });

  it("binds an entry appended twice in one call once, committed when either copy is", async () => {
    const { db, statements } = recording();
    const ledger = createSqlForgetLedger({
      db,
      table: `"t"`,
      dialect: postgresqlDialect,
      tenant: DEFAULT_TENANT,
      ensureSchema: async () => {},
      close: async () => {},
    });
    await ledger.append([
      { ...entry(0), committed: false },
      entry(0),
      entry(1),
      { ...entry(1), committed: false },
      { ...entry(2), committed: false },
      { ...entry(2), committed: false },
    ]);
    const [, , insert] = statements;
    expect(insert?.[1]).toHaveLength(57);
    expect([insert?.[1][1], insert?.[1][11]]).toEqual(["e-0", 1]);
    expect([insert?.[1][20], insert?.[1][30]]).toEqual(["e-1", 1]);
    expect([insert?.[1][39], insert?.[1][49]]).toEqual(["e-2", 0]);
  });

  it("adds the disclosure column, if missing on PostgreSQL, which SQLite checks before", () => {
    expect(forgetLedgerDisclosureStatement(`"t"`, postgresqlDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN IF NOT EXISTS "disclosure" TEXT`,
    );
    expect(forgetLedgerDisclosureStatement(`"t"`, sqliteDialect)).toBe(
      `ALTER TABLE "t" ADD COLUMN "disclosure" TEXT`,
    );
  });

  it("reads the categories of an entry back, null for a forgetting of the person as a whole", async () => {
    const { db } = recording([
      {
        event_id: "e-0",
        person: "c-0",
        forgotten_at: "2026-01-01T00:00:00.000Z",
        reason: "requested",
        fingerprints: `["k-0"]`,
        categories: null,
      },
      {
        event_id: "e-1",
        person: "c-1",
        forgotten_at: "2026-01-01T00:00:00.000Z",
        reason: "requested",
        fingerprints: `["k-1"]`,
        categories: `["profile"]`,
      },
    ]);
    const ledger = createSqlForgetLedger({
      db,
      table: `"t"`,
      dialect: sqliteDialect,
      tenant: DEFAULT_TENANT,
      ensureSchema: async () => {},
      close: async () => {},
    });
    expect(await ledger.read({ limit: 2 })).toEqual([entry(0), entry(1)]);
  });

  it("creates its table before the first statement, and again after that failed", async () => {
    const { db, statements } = recording();
    let attempts = 0;
    const ledger = createSqlForgetLedger({
      db,
      table: `"t"`,
      dialect: postgresqlDialect,
      tenant: "t-1",
      ensureSchema: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("database is down");
      },
      close: async () => {},
    });
    await expect(ledger.read({ limit: 1 })).rejects.toThrow("database is down");
    expect(statements).toEqual([]);
    await ledger.read({ limit: 1 });
    await ledger.append([entry(1)]);
    expect(attempts).toBe(2);
    // The read, then the fence the append reads first, its landings and the append, all of the
    // tenant.
    expect(statements.map(([, params]) => params[0])).toEqual(["t-1", "t-1", "t-1", "t-1"]);
  });

  it("puts its writes behind the tenant's advisory lock first, on an engine with one", async () => {
    const { db, statements } = recording();
    const locked = createSqlForgetLedger({
      db,
      table: `"t"`,
      dialect: postgresqlDialect,
      tenant: "acme",
      lockKey: "bounda:s.t",
      ensureSchema: async () => {},
      close: async () => {},
    });
    await locked.raiseMark("restore:generation", {
      value: 2,
      raisedAt: "2026-01-01T00:00:00.000Z",
    });
    expect(statements[0]).toEqual([
      "SELECT pg_advisory_xact_lock_shared(hashtext($1), hashtext($2))",
      ["bounda:s.t", "acme"],
    ]);
  });
});
