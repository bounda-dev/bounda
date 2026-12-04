import { describe, expect, it } from "vitest";
import { pendingEvent, testMetadata } from "../testing/fixtures.ts";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import { MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";
import {
  eventTypeOfRow,
  eventTypesTableStatement,
  fillOpenedEventTypesStatement,
  kindsOfEvents,
  pendingEventTypes,
  recordEventTypesStatements,
  streamHeadStatement,
} from "./event-types.ts";

const ofKind = (aggregateType: string, type: string, schemaVersion: number, opened = false) => ({
  aggregateType,
  type,
  schemaVersion,
  opened,
});

describe("eventTypesTableStatement", () => {
  it("keys the catalogue by aggregate type, type and schema version, without a rowid on SQLite, each kind not opened until marked", () => {
    expect(eventTypesTableStatement({ dialect: sqliteDialect, table: '"t"' })).toBe(
      `CREATE TABLE IF NOT EXISTS "t" (
    "aggregate_type" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "schema_version" INTEGER NOT NULL,
    "opened" INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY ("aggregate_type", "type", "schema_version")
  ) WITHOUT ROWID`,
    );
    const postgresql = eventTypesTableStatement({ dialect: postgresqlDialect, table: '"t"' });
    expect(postgresql).toContain('"opened" boolean NOT NULL DEFAULT false,');
    expect(postgresql).toMatch(
      /PRIMARY KEY \("aggregate_type", "type", "schema_version"\)\n {2}\)$/,
    );
  });
});

describe("kindsOfEvents", () => {
  it("takes each event's aggregate type, type and the schema version its metadata names, opened when the event is at version 1 of its stream", () => {
    expect(
      kindsOfEvents(
        [
          {
            ...pendingEvent({ aggregateType: "order", aggregateId: "1", version: 1, type: "A" }),
            metadata: { ...testMetadata, schemaVersion: 3 },
          },
          {
            ...pendingEvent({ aggregateType: "order", aggregateId: "1", version: 2, type: "B" }),
            metadata: { ...testMetadata, schemaVersion: 3 },
          },
        ],
        false,
      ),
    ).toEqual([ofKind("order", "A", 3, true), ofKind("order", "B", 3)]);
  });

  it("opens with the first event the runtime did not write, unless the stream already held one", () => {
    const events = [
      {
        ...pendingEvent({ aggregateType: "order", aggregateId: "1", version: 2, type: "S" }),
        metadata: { ...testMetadata, system: true },
      },
      pendingEvent({ aggregateType: "order", aggregateId: "1", version: 3, type: "A" }),
      pendingEvent({ aggregateType: "order", aggregateId: "1", version: 4, type: "B" }),
    ];
    expect(kindsOfEvents(events, false)).toEqual([
      ofKind("order", "S", 1),
      ofKind("order", "A", 1, true),
      ofKind("order", "B", 1),
    ]);
    expect(kindsOfEvents(events, true)).toEqual([
      ofKind("order", "S", 1),
      ofKind("order", "A", 1),
      ofKind("order", "B", 1),
    ]);
  });
});

describe("streamHeadStatement", () => {
  it("searches the stream for an event the runtime did not write only when asked to", () => {
    expect(streamHeadStatement({ dialect: postgresqlDialect, events: '"e"', held: false })).toBe(
      'SELECT COALESCE(MAX("version"), 0) AS "version", FALSE AS "held" FROM "e" WHERE "aggregate_type" = $1 AND "aggregate_id" = $2',
    );
    expect(streamHeadStatement({ dialect: postgresqlDialect, events: '"e"', held: true })).toBe(
      `SELECT COALESCE(MAX("version"), 0) AS "version", EXISTS (SELECT 1 FROM "e" AS "held" WHERE "held"."aggregate_type" = $3 AND "held"."aggregate_id" = $4 AND ("held"."metadata"->>'system')::boolean IS NOT TRUE) AS "held" FROM "e" WHERE "aggregate_type" = $1 AND "aggregate_id" = $2`,
    );
    expect(streamHeadStatement({ dialect: sqliteDialect, events: '"e"', held: true })).toContain(
      `EXISTS (SELECT 1 FROM "e" AS "held" WHERE "held"."aggregate_type" = ? AND "held"."aggregate_id" = ? AND COALESCE(json_extract("held"."metadata", '$.system'), 0) = 0) AS "held"`,
    );
  });
});

describe("pendingEventTypes", () => {
  it("holds every kind added, each once, in the order the catalogue records them", () => {
    const pending = pendingEventTypes();
    expect(pending.held()).toEqual([]);
    pending.add([ofKind("order", "b", 1), ofKind("order", "a", 2)]);
    pending.add([ofKind("order", "a", 2), ofKind("Zeta", "z", 1)]);
    expect(pending.held()).toEqual([
      ofKind("Zeta", "z", 1),
      ofKind("order", "a", 2),
      ofKind("order", "b", 1),
    ]);
  });

  it("holds a kind opened when any event that added it opened a stream", () => {
    const pending = pendingEventTypes();
    pending.add([ofKind("order", "a", 1, true), ofKind("order", "b", 1)]);
    pending.add([ofKind("order", "a", 1), ofKind("order", "b", 1, true)]);
    expect(pending.held()).toEqual([ofKind("order", "a", 1, true), ofKind("order", "b", 1, true)]);
  });
});

describe("recordEventTypesStatements", () => {
  it("records nothing for no kinds", () => {
    expect(
      recordEventTypesStatements({ dialect: postgresqlDialect, table: '"t"', kinds: [] }),
    ).toEqual([]);
  });

  it("records each kind once, leaving one already there as it is, and then marks opened the kind of the event at version 1", () => {
    expect(
      recordEventTypesStatements({
        dialect: postgresqlDialect,
        table: '"t"',
        kinds: [
          ofKind("order", "OrderPlaced", 1),
          ofKind("order", "OrderPlaced", 1, true),
          ofKind("order", "OrderPlaced", 2),
        ],
      }),
    ).toEqual([
      {
        sql: 'INSERT INTO "t" ("aggregate_type", "type", "schema_version", "opened") VALUES ($1, $2, $3, TRUE), ($4, $5, $6, FALSE) ON CONFLICT DO NOTHING',
        params: ["order", "OrderPlaced", 1, "order", "OrderPlaced", 2],
      },
      {
        sql: 'UPDATE "t" SET "opened" = TRUE WHERE "aggregate_type" = $1 AND "type" = $2 AND "schema_version" = $3 AND NOT "opened"',
        params: ["order", "OrderPlaced", 1],
      },
    ]);
  });

  it("marks no kind opened that no event opened a stream in", () => {
    const statements = recordEventTypesStatements({
      dialect: sqliteDialect,
      table: '"t"',
      kinds: [ofKind("order", "OrderPlaced", 1), ofKind("order", "OrderPaid", 1)],
    });
    expect(statements).toEqual([
      {
        sql: 'INSERT INTO "t" ("aggregate_type", "type", "schema_version", "opened") VALUES (?, ?, ?, FALSE), (?, ?, ?, FALSE) ON CONFLICT DO NOTHING',
        params: ["order", "OrderPaid", 1, "order", "OrderPlaced", 1],
      },
    ]);
  });

  it("records the kinds in one order every writer shares: by aggregate type and type in code points, then by schema version", () => {
    const [statement] = recordEventTypesStatements({
      dialect: sqliteDialect,
      table: '"t"',
      kinds: [
        ofKind("order", "a", 10),
        ofKind("order", "a", 2),
        ofKind("order", "B", 1),
        ofKind("Zeta", "z", 1),
        ofKind("order", "B", 1),
      ],
    });
    expect(statement?.params).toEqual([
      "Zeta",
      "z",
      1,
      "order",
      "B",
      1,
      "order",
      "a",
      2,
      "order",
      "a",
      10,
    ]);
  });

  it("splits the kinds across statements within the parameters one carries, numbering each from the first", () => {
    const perStatement = Math.floor(MAX_PARAMETERS_PER_STATEMENT / 3);
    const statements = recordEventTypesStatements({
      dialect: postgresqlDialect,
      table: '"t"',
      kinds: Array.from({ length: perStatement + 1 }, (_, index) =>
        ofKind("order", `T${String(index).padStart(3, "0")}`, 1),
      ),
    });
    expect(statements.map(({ params }) => params.length)).toEqual([perStatement * 3, 3]);
    expect(statements[1]).toEqual({
      sql: 'INSERT INTO "t" ("aggregate_type", "type", "schema_version", "opened") VALUES ($1, $2, $3, FALSE) ON CONFLICT DO NOTHING',
      params: ["order", `T${String(perStatement).padStart(3, "0")}`, 1],
    });
  });
});

describe("fillOpenedEventTypesStatement", () => {
  it("marks opened every kind an event that opened its stream is stored in, read in the engine's expressions for its schema version and for an event the runtime wrote", () => {
    expect(
      fillOpenedEventTypesStatement({
        dialect: sqliteDialect,
        table: '"t"',
        events: '"e"',
        schemaVersion: "sv",
      }),
    ).toBe(
      `UPDATE "t" SET "opened" = TRUE WHERE NOT "opened" AND ("aggregate_type", "type", "schema_version") IN (SELECT "event"."aggregate_type", "event"."type", sv FROM "e" AS "event" WHERE ("event"."version" = 1 OR (COALESCE(json_extract("event"."metadata", '$.system'), 0) = 0 AND NOT EXISTS (SELECT 1 FROM "e" AS "earlier" WHERE "earlier"."aggregate_type" = "event"."aggregate_type" AND "earlier"."aggregate_id" = "event"."aggregate_id" AND "earlier"."version" < "event"."version" AND COALESCE(json_extract("earlier"."metadata", '$.system'), 0) = 0))))`,
    );
    expect(
      fillOpenedEventTypesStatement({
        dialect: postgresqlDialect,
        table: '"t"',
        events: '"e"',
        schemaVersion: "sv",
      }),
    ).toContain(`("event"."metadata"->>'system')::boolean IS NOT TRUE`);
  });
});

describe("eventTypeOfRow", () => {
  it("reads a row's schema version as a number, as an engine that returns it as text gives it", () => {
    expect(
      eventTypeOfRow({
        aggregate_type: "order",
        type: "OrderPlaced",
        schema_version: "2",
        opened: false,
      }),
    ).toEqual({ aggregateType: "order", type: "OrderPlaced", schemaVersion: 2, opened: false });
  });

  it("reads opened from PostgreSQL's boolean and from SQLite's integer, as a number or a bigint", () => {
    const row = { aggregate_type: "order", type: "OrderPlaced", schema_version: 1 };
    expect(eventTypeOfRow({ ...row, opened: true }).opened).toBe(true);
    expect(eventTypeOfRow({ ...row, opened: 1 }).opened).toBe(true);
    expect(eventTypeOfRow({ ...row, opened: 1n }).opened).toBe(true);
    expect(eventTypeOfRow({ ...row, opened: 0 }).opened).toBe(false);
    expect(eventTypeOfRow({ ...row, opened: 0n }).opened).toBe(false);
  });
});
