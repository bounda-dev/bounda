import { describe, expect, it } from "vitest";
import type { EventTypeMarks } from "../storage/event-store.ts";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import {
  eventMarksTableStatement,
  marksOfRow,
  recordMarksStatements,
  recordSealedStatements,
  selectMarksStatement,
  widenedHolds,
} from "./event-marks.ts";
import { MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";

const MARKS = { person: "customerId", fields: ["email"], categories: { email: "contact" } };

const set = (type: string, fingerprint: string, aggregateType = "order"): EventTypeMarks => ({
  aggregateType,
  type,
  fingerprint,
  marks: MARKS,
});

const AT = "2026-01-01T00:00:00.000Z";

describe("eventMarksTableStatement", () => {
  it("keys the sets by aggregate type, type and fingerprint, numbered by a rowid on SQLite and a serial on PostgreSQL", () => {
    const sqlite = eventMarksTableStatement({ dialect: sqliteDialect, table: '"m"' });
    expect(sqlite).toContain('"seq" INTEGER PRIMARY KEY AUTOINCREMENT');
    expect(sqlite).toContain('UNIQUE ("aggregate_type", "type", "fingerprint")');
    expect(sqlite).toContain('"marks" TEXT,');
    expect(sqlite).toContain('"sealed_through" INTEGER,');
    expect(sqlite).toContain('"begins" INTEGER NOT NULL DEFAULT 0,');
    const postgresql = eventMarksTableStatement({ dialect: postgresqlDialect, table: '"m"' });
    expect(postgresql).toContain('"seq" BIGSERIAL NOT NULL');
    expect(postgresql).toContain('PRIMARY KEY ("aggregate_type", "type", "fingerprint")');
    expect(postgresql).toContain('"marks" jsonb,');
    expect(postgresql).toContain('"sealed_through" bigint,');
    expect(postgresql).toContain('"begins" boolean NOT NULL DEFAULT false,');
  });
});

describe("recordMarksStatements", () => {
  it("records nothing for no sets", () => {
    expect(
      recordMarksStatements({ dialect: sqliteDialect, table: '"m"', marks: [], at: AT }),
    ).toEqual([]);
  });

  it("records each set with when it was seen and whether it begins, leaving one already there as it is but for begins, which one given with it raises, its marks as JSON and none as null", () => {
    expect(
      recordMarksStatements({
        dialect: sqliteDialect,
        table: '"m"',
        marks: [
          { ...set("OrderPlaced", "a"), begins: true },
          { ...set("OrderPaid", "b"), marks: null },
        ],
        at: AT,
      }),
    ).toEqual([
      {
        sql: 'INSERT INTO "m" ("aggregate_type", "type", "fingerprint", "marks", "first_seen_at", "begins") VALUES (?, ?, ?, ?, ?, FALSE), (?, ?, ?, ?, ?, TRUE) ON CONFLICT ("aggregate_type", "type", "fingerprint") DO NOTHING',
        params: [
          "order",
          "OrderPaid",
          "b",
          null,
          AT,
          "order",
          "OrderPlaced",
          "a",
          JSON.stringify(MARKS),
          AT,
        ],
      },
      {
        sql: 'UPDATE "m" SET "begins" = TRUE WHERE "aggregate_type" = ? AND "type" = ? AND "fingerprint" = ? AND NOT "begins"',
        params: ["order", "OrderPlaced", "a"],
      },
    ]);
  });

  it("records the sets in one order every writer shares, by aggregate type, type and fingerprint in code points, the first given of two that share them", () => {
    const [statement] = recordMarksStatements({
      dialect: postgresqlDialect,
      table: '"m"',
      marks: [
        set("a", "2"),
        set("a", "10"),
        set("B", "1"),
        set("z", "1", "Zeta"),
        { ...set("B", "1"), marks: null },
      ],
      at: AT,
    });
    const keys = [];
    const params = statement?.params ?? [];
    for (let index = 0; index < params.length; index += 5) {
      keys.push([params[index], params[index + 1], params[index + 2], params[index + 3]]);
    }
    expect(keys.map((key) => key.slice(0, 3))).toEqual([
      ["Zeta", "z", "1"],
      ["order", "B", "1"],
      ["order", "a", "10"],
      ["order", "a", "2"],
    ]);
    expect(keys[1]?.[3]).not.toBeNull();
  });

  it("updates the sets already recorded one row after the other in that same order, raising begins and widening holds of each before the next, so two writers that update rows of both never lock them in opposite orders", () => {
    const holding = (type: string, begins: boolean): EventTypeMarks => ({
      ...set(type, "f"),
      marks: { ...MARKS, holds: ["email"] },
      begins,
    });
    const updates = recordMarksStatements({
      dialect: postgresqlDialect,
      table: '"m"',
      marks: [holding("X", true), holding("A", false), holding("M", true)],
      at: AT,
    })
      .slice(1)
      .map(({ sql, params }) => [
        sql.includes('"begins" = TRUE') ? "begins" : "holds",
        params.slice(0, 3),
      ]);
    expect(updates).toEqual([
      ["holds", ["order", "A", "f"]],
      ["begins", ["order", "M", "f"]],
      ["holds", ["order", "M", "f"]],
      ["begins", ["order", "X", "f"]],
      ["holds", ["order", "X", "f"]],
    ]);
  });

  it("widens the holds of a set already recorded in one statement whose placeholders name each of its parameters, on SQLite and on PostgreSQL", () => {
    for (const dialect of [sqliteDialect, postgresqlDialect]) {
      const [, widen] = recordMarksStatements({
        dialect,
        table: '"m"',
        marks: [{ ...set("OrderPlaced", "a"), marks: { ...MARKS, holds: ["email"] } }],
        at: AT,
      });
      const { sql = "", params = [] } = widen ?? {};
      expect(sql).toMatch(/^UPDATE "m" SET "marks" = /);
      const named =
        dialect === sqliteDialect
          ? Array.from(sql.matchAll(/\?/g), (_, index) => index + 1)
          : Array.from(sql.matchAll(/\$(\d+)/g), ([, index]) => Number(index));
      expect([...new Set(named)].sort((a, b) => a - b)).toEqual(
        params.map((_, index) => index + 1),
      );
    }
  });

  it("splits the sets across statements within the parameters one carries, numbering each from the first, row after row", () => {
    const perStatement = Math.floor(MAX_PARAMETERS_PER_STATEMENT / 5);
    const statements = recordMarksStatements({
      dialect: postgresqlDialect,
      table: '"m"',
      marks: Array.from({ length: perStatement + 1 }, (_, index) =>
        set(`T${String(index).padStart(3, "0")}`, "f"),
      ),
      at: AT,
    });
    expect(statements.map(({ params }) => params.length)).toEqual([perStatement * 5, 5]);
    expect(statements[0]?.sql).toContain(
      "VALUES ($1, $2, $3, $4, $5, FALSE), ($6, $7, $8, $9, $10, FALSE), (",
    );
    expect(statements[1]?.sql).toBe(
      'INSERT INTO "m" ("aggregate_type", "type", "fingerprint", "marks", "first_seen_at", "begins") VALUES ($1, $2, $3, $4, $5, FALSE) ON CONFLICT ("aggregate_type", "type", "fingerprint") DO NOTHING',
    );
  });
});

describe("widenedHolds", () => {
  const recorded = { ...MARKS, holds: ["email", "phone"] };

  it("adds the holds given that the recorded ones lack, in code-point order", () => {
    expect(widenedHolds(recorded, { ...MARKS, holds: ["Zip", "email"] })).toEqual({
      ...MARKS,
      holds: ["Zip", "email", "phone"],
    });
  });

  it("is null when the recorded holds already hold every one given, or either has none", () => {
    expect(widenedHolds(recorded, { ...MARKS, holds: ["phone"] })).toBeNull();
    expect(widenedHolds(recorded, { ...MARKS, holds: [] })).toBeNull();
    expect(widenedHolds(MARKS, { ...MARKS, holds: ["phone"] })).toBeNull();
    expect(widenedHolds(recorded, MARKS)).toBeNull();
  });
});

describe("selectMarksStatement", () => {
  it("reads the sets of one type in the order they were first recorded", () => {
    expect(
      selectMarksStatement({
        dialect: postgresqlDialect,
        table: '"m"',
        of: { aggregateType: "order", type: "OrderPlaced" },
      }),
    ).toEqual({
      sql: 'SELECT "aggregate_type", "type", "fingerprint", "marks", "first_seen_at", "sealed_through", "begins" FROM "m" WHERE "aggregate_type" = $1 AND "type" = $2 ORDER BY "seq"',
      params: ["order", "OrderPlaced"],
    });
  });

  it("reads the sets of every type in the order they were first recorded when no type is given", () => {
    expect(selectMarksStatement({ dialect: postgresqlDialect, table: '"m"' })).toEqual({
      sql: 'SELECT "aggregate_type", "type", "fingerprint", "marks", "first_seen_at", "sealed_through", "begins" FROM "m" ORDER BY "seq"',
      params: [],
    });
  });
});

describe("marksOfRow", () => {
  const row = { aggregate_type: "order", type: "OrderPlaced", fingerprint: "a", first_seen_at: AT };

  it("reads the marks as SQLite's JSON text and as PostgreSQL's parsed jsonb alike", () => {
    const expected = {
      aggregateType: "order",
      type: "OrderPlaced",
      fingerprint: "a",
      marks: MARKS,
      firstSeenAt: AT,
      sealedThrough: null,
      begins: false,
    };
    expect(marksOfRow({ ...row, marks: JSON.stringify(MARKS), begins: 0 })).toEqual(expected);
    expect(marksOfRow({ ...row, marks: MARKS, begins: false })).toEqual(expected);
  });

  it("reads whether a set begins as SQLite's integer and as PostgreSQL's boolean alike", () => {
    expect(marksOfRow({ ...row, marks: null, begins: 1 }).begins).toBe(true);
    expect(marksOfRow({ ...row, marks: null, begins: true }).begins).toBe(true);
  });

  it("reads no marks as null", () => {
    expect(marksOfRow({ ...row, marks: null }).marks).toBeNull();
  });

  it("reads the position sealed through as a number, PostgreSQL's bigint text included", () => {
    expect(marksOfRow({ ...row, marks: null, sealed_through: 7 }).sealedThrough).toBe(7);
    expect(marksOfRow({ ...row, marks: null, sealed_through: "9" }).sealedThrough).toBe(9);
  });
});

describe("recordSealedStatements", () => {
  it("raises the sets given of each type, then clears the type's others sealed no further once one given is recorded, the types in the order recordMarks writes them", () => {
    const statements = recordSealedStatements({
      dialect: sqliteDialect,
      table: '"m"',
      sets: [
        { aggregateType: "order", type: "OrderPlaced", fingerprint: "b" },
        { aggregateType: "order", type: "OrderPaid", fingerprint: "x" },
        { aggregateType: "order", type: "OrderPlaced", fingerprint: "a" },
        { aggregateType: "order", type: "OrderPlaced", fingerprint: "b" },
      ],
      through: 7,
    });
    expect(statements).toEqual([
      {
        sql: 'UPDATE "m" SET "sealed_through" = ? WHERE "aggregate_type" = ? AND "type" = ? AND "fingerprint" IN (?) AND ("sealed_through" IS NULL OR "sealed_through" < ?)',
        params: [7, "order", "OrderPaid", "x", 7],
      },
      {
        sql: 'UPDATE "m" SET "sealed_through" = NULL WHERE "aggregate_type" = ? AND "type" = ? AND "fingerprint" NOT IN (?) AND "sealed_through" <= ? AND EXISTS (SELECT 1 FROM "m" AS "own" WHERE "own"."aggregate_type" = ? AND "own"."type" = ? AND "own"."fingerprint" IN (?))',
        params: ["order", "OrderPaid", "x", 7, "order", "OrderPaid", "x"],
      },
      {
        sql: 'UPDATE "m" SET "sealed_through" = ? WHERE "aggregate_type" = ? AND "type" = ? AND "fingerprint" IN (?, ?) AND ("sealed_through" IS NULL OR "sealed_through" < ?)',
        params: [7, "order", "OrderPlaced", "a", "b", 7],
      },
      {
        sql: 'UPDATE "m" SET "sealed_through" = NULL WHERE "aggregate_type" = ? AND "type" = ? AND "fingerprint" NOT IN (?, ?) AND "sealed_through" <= ? AND EXISTS (SELECT 1 FROM "m" AS "own" WHERE "own"."aggregate_type" = ? AND "own"."type" = ? AND "own"."fingerprint" IN (?, ?))',
        params: ["order", "OrderPlaced", "a", "b", 7, "order", "OrderPlaced", "a", "b"],
      },
    ]);
  });

  it("numbers PostgreSQL's placeholders in the order their values are given, in each statement", () => {
    const [raise, clear] = recordSealedStatements({
      dialect: postgresqlDialect,
      table: '"m"',
      sets: [{ aggregateType: "order", type: "OrderPlaced", fingerprint: "a" }],
      through: 7,
    });
    expect(raise?.sql).toContain('= $1 WHERE "aggregate_type" = $2 AND "type" = $3');
    expect(raise?.sql).toContain('IN ($4) AND ("sealed_through" IS NULL OR "sealed_through" < $5)');
    expect(clear?.sql).toContain('NOT IN ($3) AND "sealed_through" <= $4');
    expect(clear?.sql).toContain('"own"."type" = $6 AND "own"."fingerprint" IN ($7)');
  });

  it("writes nothing for no sets", () => {
    expect(
      recordSealedStatements({ dialect: sqliteDialect, table: '"m"', sets: [], through: 7 }),
    ).toEqual([]);
  });
});
