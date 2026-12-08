import { describe, expect, it } from "vitest";
import type { LineageName, LineageRole } from "../storage/event-store.ts";
import { postgresqlDialect, sqliteDialect } from "./dialect.ts";
import { MAX_PARAMETERS_PER_STATEMENT } from "./event-rows.ts";
import { lineageNamesTableStatement, recordLineageStatements } from "./lineage-names.ts";

const lineageName = (
  kind: string,
  scope: string,
  name: string,
  identity = name,
  role: LineageRole = "current",
): LineageName => ({ kind, scope, name, identity, role });

const UPSERT =
  'ON CONFLICT ("kind", "scope", "name") DO UPDATE SET "identity" = excluded."identity", "role" = excluded."role"';

describe("lineageNamesTableStatement", () => {
  it("keys the names by kind, scope and name, without a rowid on SQLite", () => {
    const sqlite = lineageNamesTableStatement({ dialect: sqliteDialect, table: '"l"' });
    expect(sqlite).toContain('PRIMARY KEY ("kind", "scope", "name")');
    expect(sqlite).toMatch(/\) WITHOUT ROWID$/);
    expect(lineageNamesTableStatement({ dialect: postgresqlDialect, table: '"l"' })).toBe(
      sqlite.replace(" WITHOUT ROWID", ""),
    );
  });
});

describe("recordLineageStatements", () => {
  it("records nothing for no names", () => {
    expect(recordLineageStatements({ dialect: sqliteDialect, table: '"l"', names: [] })).toEqual(
      [],
    );
  });

  it("writes each name once, the last given counting, in the code-point order of kind, scope and name", () => {
    expect(
      recordLineageStatements({
        dialect: postgresqlDialect,
        table: '"l"',
        names: [
          lineageName("process", "a", "A"),
          lineageName("event", "order", "b"),
          lineageName("event", "order", "B", "B", "former"),
          lineageName("event", "customer", "Z"),
          lineageName("event", "order", "B", "A", "merged"),
        ],
      }),
    ).toEqual([
      {
        sql: `INSERT INTO "l" ("kind", "scope", "name", "identity", "role") VALUES ($1, $2, $3, $4, $5), ($6, $7, $8, $9, $10), ($11, $12, $13, $14, $15), ($16, $17, $18, $19, $20) ${UPSERT}`,
        params: [
          ...["event", "customer", "Z", "Z", "current"],
          ...["event", "order", "B", "A", "merged"],
          ...["event", "order", "b", "b", "current"],
          ...["process", "a", "A", "A", "current"],
        ],
      },
    ]);
  });

  it("splits the names over statements within the parameters one takes, each numbering its own", () => {
    const perStatement = Math.floor(MAX_PARAMETERS_PER_STATEMENT / 5);
    const names = Array.from({ length: perStatement + 1 }, (_, index) =>
      lineageName("event", "order", `E${String(index).padStart(3, "0")}`),
    );
    const statements = recordLineageStatements({
      dialect: postgresqlDialect,
      table: '"l"',
      names,
    });
    expect(statements.map(({ params }) => params.length)).toEqual([perStatement * 5, 5]);
    expect(statements[1]?.sql).toBe(
      `INSERT INTO "l" ("kind", "scope", "name", "identity", "role") VALUES ($1, $2, $3, $4, $5) ${UPSERT}`,
    );
    expect(statements.flatMap(({ params }) => params)).toEqual(
      names.flatMap(({ kind, scope, name, identity, role }) => [kind, scope, name, identity, role]),
    );
  });
});
