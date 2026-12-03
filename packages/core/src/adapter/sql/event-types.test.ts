import { describe, expect, it } from "vitest";
import { pendingEvent, testMetadata } from "../testing/fixtures.ts";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import { MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";
import {
  eventTypeOfRow,
  eventTypesTableStatement,
  kindsOfEvents,
  pendingEventTypes,
  recordEventTypesStatements,
} from "./event-types.ts";

const ofKind = (aggregateType: string, type: string, schemaVersion: number) => ({
  aggregateType,
  type,
  schemaVersion,
});

describe("eventTypesTableStatement", () => {
  it("keys the catalogue by aggregate type, type and schema version, without a rowid on SQLite", () => {
    expect(eventTypesTableStatement({ dialect: sqliteDialect, table: '"t"' })).toBe(
      `CREATE TABLE IF NOT EXISTS "t" (
    "aggregate_type" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "schema_version" INTEGER NOT NULL,
    PRIMARY KEY ("aggregate_type", "type", "schema_version")
  ) WITHOUT ROWID`,
    );
    expect(eventTypesTableStatement({ dialect: postgresqlDialect, table: '"t"' })).toMatch(
      /PRIMARY KEY \("aggregate_type", "type", "schema_version"\)\n {2}\)$/,
    );
  });
});

describe("kindsOfEvents", () => {
  it("takes each event's aggregate type, type and the schema version its metadata names", () => {
    expect(
      kindsOfEvents([
        {
          ...pendingEvent({ aggregateType: "order", aggregateId: "1", version: 1, type: "A" }),
          metadata: { ...testMetadata, schemaVersion: 3 },
        },
      ]),
    ).toEqual([{ aggregateType: "order", type: "A", schemaVersion: 3 }]);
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
});

describe("recordEventTypesStatements", () => {
  it("records nothing for no kinds", () => {
    expect(
      recordEventTypesStatements({ dialect: postgresqlDialect, table: '"t"', kinds: [] }),
    ).toEqual([]);
  });

  it("records each kind once, leaving one already there as it is", () => {
    expect(
      recordEventTypesStatements({
        dialect: postgresqlDialect,
        table: '"t"',
        kinds: [
          ofKind("order", "OrderPlaced", 1),
          ofKind("order", "OrderPlaced", 1),
          ofKind("order", "OrderPlaced", 2),
        ],
      }),
    ).toEqual([
      {
        sql: 'INSERT INTO "t" ("aggregate_type", "type", "schema_version") VALUES ($1, $2, $3), ($4, $5, $6) ON CONFLICT DO NOTHING',
        params: ["order", "OrderPlaced", 1, "order", "OrderPlaced", 2],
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
      sql: 'INSERT INTO "t" ("aggregate_type", "type", "schema_version") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
      params: ["order", `T${String(perStatement).padStart(3, "0")}`, 1],
    });
  });
});

describe("eventTypeOfRow", () => {
  it("reads a row's schema version as a number, as an engine that returns it as text gives it", () => {
    expect(
      eventTypeOfRow({ aggregate_type: "order", type: "OrderPlaced", schema_version: "2" }),
    ).toEqual({ aggregateType: "order", type: "OrderPlaced", schemaVersion: 2 });
  });
});
