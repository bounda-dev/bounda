import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "./node-sqlite.ts";

// `IF NOT EXISTS` skips in silence an index or a trigger whose name another already has, and a
// migration that changes one drops it by its name.
describe("the storage schema on SQLite", () => {
  const named = async (type: "index" | "trigger"): Promise<readonly string[]> => {
    const { adapter, db } = createNodeSqliteAdapter();
    const storage = await adapter.createStorage();
    const rows = db
      .prepare(
        `SELECT "tbl_name", "name" FROM sqlite_master WHERE "type" = ? AND "sql" IS NOT NULL ORDER BY "tbl_name", "name"`,
      )
      .all(type);
    await storage.close();
    return rows.map(({ tbl_name, name }) => `${tbl_name}: ${name}`);
  };

  it("names each index after its table and what it is for", async () => {
    expect(await named("index")).toEqual([
      "bounda_dead_letters: bounda_dead_letters_listing_idx",
      "bounda_dead_letters: bounda_dead_letters_person_idx",
      "bounda_dead_letters: bounda_dead_letters_resolved_idx",
      "bounda_dead_letters: bounda_dead_letters_state_person_idx",
      "bounda_events: bounda_events_person_idx",
      "bounda_idempotency_keys: bounda_idempotency_keys_expires_at_idx",
      "bounda_person_rows: bounda_person_rows_row_idx",
      "bounda_personal_keys: bounda_personal_keys_due_idx",
      "bounda_personal_keys: bounda_personal_keys_held_idx",
      "bounda_personal_keys: bounda_personal_keys_in_force_idx",
      "bounda_personal_keys: bounda_personal_keys_kid_idx",
      "bounda_personal_keys: bounda_personal_keys_retained_idx",
      "bounda_persons: bounda_persons_held_idx",
      "bounda_persons: bounda_persons_idle_idx",
      "bounda_scheduled_commands: bounda_scheduled_commands_claimed_at_idx",
      "bounda_scheduled_commands: bounda_scheduled_commands_execute_at_idx",
      "bounda_scheduled_commands: bounda_scheduled_commands_unclaimed_idx",
      "bounda_superseded_keys: bounda_superseded_keys_successor_idx",
    ]);
  });

  it("follows the persons of every table that names them on insert, update and delete", async () => {
    expect(await named("trigger")).toEqual(
      [
        ["dead_letters", "dead_letter_reads"],
        ["dead_letters", "dead_letters"],
        ["idempotency_keys", "idempotency_keys"],
        ["scheduled_commands", "scheduled_commands"],
        ["snapshots", "snapshots"],
      ].flatMap(([table, store]) =>
        ["delete", "insert", "update"].map(
          (event) => `bounda_${table}: bounda_person_rows_${store}_${event}`,
        ),
      ),
    );
  });
});
