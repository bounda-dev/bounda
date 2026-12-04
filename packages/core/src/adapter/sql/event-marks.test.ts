import { describe, expect, it } from "vitest";
import type { EventTypeMarks } from "../storage/event-store.ts";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import {
  eventMarksTableStatement,
  marksOfRow,
  recordMarksStatements,
  selectMarksStatement,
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
    const postgresql = eventMarksTableStatement({ dialect: postgresqlDialect, table: '"m"' });
    expect(postgresql).toContain('"seq" BIGSERIAL NOT NULL');
    expect(postgresql).toContain('PRIMARY KEY ("aggregate_type", "type", "fingerprint")');
    expect(postgresql).toContain('"marks" jsonb,');
  });
});

describe("recordMarksStatements", () => {
  it("records nothing for no sets", () => {
    expect(
      recordMarksStatements({ dialect: sqliteDialect, table: '"m"', marks: [], at: AT }),
    ).toEqual([]);
  });

  it("records each set with when it was seen, leaving one already there as it is, its marks as JSON and none as null", () => {
    expect(
      recordMarksStatements({
        dialect: sqliteDialect,
        table: '"m"',
        marks: [set("OrderPlaced", "a"), { ...set("OrderPaid", "b"), marks: null }],
        at: AT,
      }),
    ).toEqual([
      {
        sql: 'INSERT INTO "m" ("aggregate_type", "type", "fingerprint", "marks", "first_seen_at") VALUES (?, ?, ?, ?, ?), (?, ?, ?, ?, ?) ON CONFLICT ("aggregate_type", "type", "fingerprint") DO NOTHING',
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

  it("splits the sets across statements within the parameters one carries, numbering each from the first", () => {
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
    expect(statements[1]?.sql).toBe(
      'INSERT INTO "m" ("aggregate_type", "type", "fingerprint", "marks", "first_seen_at") VALUES ($1, $2, $3, $4, $5) ON CONFLICT ("aggregate_type", "type", "fingerprint") DO NOTHING',
    );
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
      sql: 'SELECT "aggregate_type", "type", "fingerprint", "marks", "first_seen_at" FROM "m" WHERE "aggregate_type" = $1 AND "type" = $2 ORDER BY "seq"',
      params: ["order", "OrderPlaced"],
    });
  });

  it("reads the sets of every type in the order they were first recorded when no type is given", () => {
    expect(selectMarksStatement({ dialect: postgresqlDialect, table: '"m"' })).toEqual({
      sql: 'SELECT "aggregate_type", "type", "fingerprint", "marks", "first_seen_at" FROM "m" ORDER BY "seq"',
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
    };
    expect(marksOfRow({ ...row, marks: JSON.stringify(MARKS) })).toEqual(expected);
    expect(marksOfRow({ ...row, marks: MARKS })).toEqual(expected);
  });

  it("reads no marks as null", () => {
    expect(marksOfRow({ ...row, marks: null }).marks).toBeNull();
  });
});
