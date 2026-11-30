import { describe, expect, it } from "vitest";
import type { Placement } from "../adapter-definition.ts";
import { createSqliteAdapter } from "./adapter.ts";

// An adapter whose connection no test opens: what it brings is read without one.
const adapterOf = (ephemeral: boolean, placement?: Placement) =>
  createSqliteAdapter({
    name: "unopened",
    options: {},
    tablePrefix: "bounda_",
    acquire: () => {
      throw new Error("never opened here");
    },
    release: async () => {},
    ephemeral,
    ...(placement === undefined ? {} : { placement }),
  });

describe("a SQLite database in the process alone", () => {
  it("brings a forget ledger in memory, kept where the database says it is, as it brings its keys", () => {
    const placed = adapterOf(true, { location: "eu" });
    expect(placed.ephemeralForgetLedger).toMatchObject({
      kind: "bounda-forget-ledger",
      location: "eu",
    });
    expect(placed.ephemeralKeys).toBeDefined();
    const unplaced = adapterOf(true).ephemeralForgetLedger;
    expect(unplaced).toMatchObject({ kind: "bounda-forget-ledger" });
    expect(unplaced).not.toHaveProperty("location");
  });

  it("brings none for a database that outlives the process", () => {
    const kept = adapterOf(false, { location: "eu" });
    expect(Object.hasOwn(kept, "ephemeralForgetLedger")).toBe(false);
    expect(Object.hasOwn(kept, "ephemeralKeys")).toBe(false);
  });
});
