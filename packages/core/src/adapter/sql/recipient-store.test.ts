import type { SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { createNodeSqliteAdapter } from "../sqlite/node-sqlite.ts";
import { storageTablesFor } from "../sqlite/schema.ts";
import { sqliteDialect } from "./dialect.ts";
import { DEFAULT_TABLE_PREFIX } from "./identifiers.ts";
import { createSqlRecipientStore } from "./recipient-store.ts";
import type { SqlExecutor } from "./sql-table.ts";

describe("createSqlRecipientStore", () => {
  it("joins a renamed port's declaration without moving back what a write between its read and its own moved forward", async () => {
    const { adapter, db } = createNodeSqliteAdapter();
    const storage = await adapter.createStorage();
    const { recipients: other } = storage;
    await other.declare(
      [{ port: "customer.newsletter", implementation: "mailchimp", categories: ["invoices"] }],
      3,
      "t",
    );
    await other.caughtUp({ port: "customer.newsletter", implementation: "mailchimp" }, 3);
    await other.declare(
      [{ port: "customer.mailer", implementation: "mailchimp", categories: ["contact"] }],
      5,
      "t",
    );
    await other.caughtUp({ port: "customer.mailer", implementation: "mailchimp" }, 5);
    // A restore's `presumeThrough` and a catch-up's `caughtUp`, as another connection commits
    // them outside the append lock, between the rows the join reads and what it writes.
    let interleaved = false;
    const executor: SqlExecutor = {
      run: async (sql, params) => {
        db.prepare(sql).run(...(params as SQLInputValue[]));
      },
      all: async (sql, params) => {
        const rows = db.prepare(sql).all(...(params as SQLInputValue[]));
        if (!interleaved && sql.includes(`FROM ${tables.recipients}`)) {
          interleaved = true;
          await other.presumeThrough(9);
          await other.caughtUp({ port: "customer.mailer", implementation: "mailchimp" }, 11);
        }
        return rows as Record<string, unknown>[];
      },
    };
    const tables = storageTablesFor(DEFAULT_TABLE_PREFIX);
    const store = createSqlRecipientStore({
      db: executor,
      disclosures: tables.disclosures,
      recipients: tables.recipients,
      forgotten: tables.forgottenRecipients,
      dialect: sqliteDialect,
    });
    await store.rename({ from: { port: "customer.newsletter" }, to: { port: "customer.mailer" } });
    expect(interleaved).toBe(true);
    expect(await other.declared()).toEqual([
      {
        port: "customer.mailer",
        implementation: "mailchimp",
        categories: ["contact", "invoices"],
        presumedThrough: 9,
        caughtUpThrough: 11,
        declaredAt: "t",
      },
    ]);
    await storage.close();
  });
});
