import { describe, expect, it } from "vitest";
import { DEFAULT_TENANT } from "../../kernel/personal-data/tenant-keys.ts";
import type { ForgetLedgerEntry, LedgerDisclosure } from "../storage/forget-ledger.ts";
import type { SqlDatabase, SqlTransaction } from "./database.ts";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import {
  createSqlForgetLedger,
  forgetLedgerAppliedAgainStatement,
  forgetLedgerCategoriesStatement,
  forgetLedgerCommittedStatement,
  forgetLedgerDisclosureStatement,
  forgetLedgerLatestSchema,
  forgetLedgerReachedStatement,
  forgetLedgerReasonStatements,
  forgetLedgerRedactionStatement,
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
      return rows;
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

  it("inserts at most 7 entries a statement, each bound to its own numbered parameters", async () => {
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
      recipient: "Mailchimp",
      kind: "processor",
      country: "US",
      transfer: {
        safeguard: "standard-contractual-clauses",
        article: "46(2)(c)",
        regime: "US",
        partialAdequacy: null,
      },
      category: "contact",
    };
    await ledger.append([
      ...Array.from({ length: 8 }, (_, index) => entry(index)),
      {
        ...unrecorded,
        reason: "retention",
        restriction: {
          type: "ProcessingRestrictionLifted",
          payload: {
            personId: "c-10",
            grounds: ["legal-claims"],
            categories: null,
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
      },
    ]);
    // The fence of the tenant first, in the same transaction.
    expect(statements[0]?.[0]).toContain('FROM "t_fence" WHERE "scope" = $1');
    expect(statements).toHaveLength(3);
    const [, first, second] = statements;
    expect(first?.[0]).toContain(
      `INSERT INTO "t" ("tenant", "event_id", "person", "forgotten_at", "reason", "fingerprints", "categories", "restriction", "redaction", "disclosure", "committed", "reached", "applied_again") VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13), ($14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26)`,
    );
    expect(first?.[0]).toContain(
      `($79, $80, $81, $82, $83, $84, $85, $86, $87, $88, $89, $90, $91) ON CONFLICT ("tenant", "event_id") DO UPDATE SET "committed" = 1 WHERE "t"."committed" = 0 AND EXCLUDED."committed" = 1`,
    );
    expect(first?.[1]).toHaveLength(91);
    expect(first?.[1].slice(0, 26)).toEqual([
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
      1,
      null,
      null,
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
      1,
      null,
      null,
    ]);
    expect(second?.[0]).toContain(
      `VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13), ($14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26), ($27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37, $38, $39), ($40, $41, $42, $43, $44, $45, $46, $47, $48, $49, $50, $51, $52) ON CONFLICT`,
    );
    expect(second?.[1].slice(13)).toEqual([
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
          restrictions: [],
        },
      }),
      null,
      null,
      1,
      null,
      null,
      DEFAULT_TENANT,
      "e-11",
      "c-11",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-11"]`,
      `["profile"]`,
      null,
      JSON.stringify(redaction),
      null,
      1,
      null,
      null,
      DEFAULT_TENANT,
      "e-12",
      "c-12",
      "2026-01-01T00:00:00.000Z",
      "requested",
      `["k-12"]`,
      null,
      null,
      null,
      JSON.stringify(disclosure),
      0,
      JSON.stringify({ position: 7, generation: 1 }),
      JSON.stringify({ eventId: "e-2", forgottenAt: "2025-12-01T00:00:00.000Z" }),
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
    const [, insert] = statements;
    expect(insert?.[1]).toHaveLength(39);
    expect([insert?.[1][1], insert?.[1][10]]).toEqual(["e-0", 1]);
    expect([insert?.[1][14], insert?.[1][23]]).toEqual(["e-1", 1]);
    expect([insert?.[1][27], insert?.[1][36]]).toEqual(["e-2", 0]);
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
    // The read, then the fence the append reads first and the append, all of the tenant.
    expect(statements.map(([, params]) => params[0])).toEqual(["t-1", "t-1", "t-1"]);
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
