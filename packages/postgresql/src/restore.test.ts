import type { Registry } from "@bounda-dev/core";
import { restoreContract } from "@bounda-dev/core/adapter/testing";
import { createTestApp } from "@bounda-dev/core/testing";
import postgres from "postgres";
import { afterAll, describe, expect, it } from "vitest";
import { postgresql } from "./index.ts";
import { startTestDatabase } from "./test-support.ts";

const testDatabase = await startTestDatabase();
const url = testDatabase?.url ?? "";
let schemas = 0;

afterAll(async () => {
  await testDatabase?.close();
});

// The server's own tools, run where the server is.
const tool = async (command: readonly string[]): Promise<void> => {
  if (testDatabase === null) return;
  const { container, database } = testDatabase;
  const { exitCode, output } = await container.exec([
    ...command,
    "--username",
    container.getUsername(),
    "--dbname",
    database,
  ]);
  if (exitCode !== 0) throw new Error(`${command[0]} exited with ${exitCode}: ${output}`);
};

describe.skipIf(testDatabase === null)("restoring a PostgreSQL schema", () => {
  restoreContract({
    hot: true,
    create: async () => {
      schemas += 1;
      const schema = `restored_${schemas}`;
      // Runs can share the container, and its /tmp.
      const file = `/tmp/${testDatabase?.database}_${schema}.dump`;
      const storage = postgresql({ url, schema, maxConnections: 3 });
      return {
        storage,
        forgetLedger: postgresql({ url, schema: `ledger_${schemas}`, maxConnections: 2 }),
        formerForgetLedger: postgresql({ url, schema: `former_${schemas}`, maxConnections: 2 }),
        // pg_dump takes a consistent snapshot while the app writes.
        backUp: () => tool(["pg_dump", "--schema", schema, "--format", "custom", "--file", file]),
        // In place, in one transaction: the app's connections see the schema before the restore or
        // after it.
        restore: async () => {
          await tool([
            "pg_restore",
            "--clean",
            "--if-exists",
            "--single-transaction",
            "--schema",
            schema,
            file,
          ]);
          return storage;
        },
      };
    },
  });
});

describe.skipIf(testDatabase === null)("pg_restore in one transaction", () => {
  it("leaves the schema as it was when it fails after the copy's rows are in", async () => {
    const schema = "restored_failing";
    const file = `/tmp/${testDatabase?.database}_${schema}.dump`;
    const { app } = await createTestApp({
      registry: { aggregates: {}, readModels: {} } as unknown as Registry,
      adapter: postgresql({ url, schema, maxConnections: 2 }),
    });
    await app.stop();
    const sql = postgres(url, { max: 1, onnotice: () => undefined });
    const tables = async (): Promise<Record<string, string[]>> => {
      const names = await sql<{ name: string }[]>`
        SELECT table_name AS name FROM information_schema.tables
        WHERE table_schema = ${schema} ORDER BY table_name`;
      const rows: Record<string, string[]> = {};
      for (const { name } of names) {
        const held = await sql.unsafe(`SELECT * FROM "${schema}"."${name}"`);
        rows[name] = held.map((row) => JSON.stringify(row)).sort();
      }
      return rows;
    };
    try {
      await sql.unsafe(
        `CREATE TABLE "${schema}"."notes" ("id" int PRIMARY KEY); INSERT INTO "${schema}"."notes" VALUES (1)`,
      );
      await tool(["pg_dump", "--schema", schema, "--format", "custom", "--file", file]);
      // A relation named as the copy's index of notes, in place of the schema's own: the restore
      // drops the schema's tables, creates them again and copies their rows in, and fails only once
      // it builds that index.
      await sql.unsafe(
        `INSERT INTO "${schema}"."notes" VALUES (2); ALTER TABLE "${schema}"."notes" DROP CONSTRAINT "notes_pkey"; CREATE TABLE "${schema}"."notes_pkey" ("x" int)`,
      );
      const before = await tables();
      expect(Object.keys(before)).toEqual(expect.arrayContaining(["bounda_events", "notes"]));
      await expect(
        tool([
          "pg_restore",
          "--clean",
          "--if-exists",
          "--single-transaction",
          "--schema",
          schema,
          file,
        ]),
      ).rejects.toThrow(/relation "notes_pkey" already exists/);
      expect(await tables()).toEqual(before);
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});
