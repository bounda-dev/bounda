import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "./node-sqlite.ts";

describe("the adapter of the kernel's tests", () => {
  it("shows an inspection made again the columns a table took and lost since", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const rows = async () =>
      (await adapter.inspect()).find(({ name }) => name === "bounda_rm_people")?.rows;
    db.exec("CREATE TABLE bounda_rm_people (id TEXT PRIMARY KEY, name TEXT)");
    db.exec("INSERT INTO bounda_rm_people VALUES ('c-1', 'Ana')");
    expect(await rows()).toEqual([{ id: "c-1", name: "Ana" }]);
    db.exec("ALTER TABLE bounda_rm_people ADD COLUMN email TEXT DEFAULT 'ana@example.com'");
    expect(await rows()).toEqual([{ id: "c-1", name: "Ana", email: "ana@example.com" }]);
    db.exec("ALTER TABLE bounda_rm_people DROP COLUMN name");
    expect(await rows()).toEqual([{ id: "c-1", email: "ana@example.com" }]);
  });
});
