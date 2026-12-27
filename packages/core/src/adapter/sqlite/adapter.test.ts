/// <reference types="node" />
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { describe, expect, it } from "vitest";
import type { SqlDatabase } from "../sql/database.ts";
import type { EncryptedFile, FileEncryption } from "../storage/encrypted-file.ts";
import { type CreateSqliteAdapterArgs, createSqliteAdapter } from "./adapter.ts";

// The adapter over a database of its own, counting the connections it holds.
const counted = (given: Partial<CreateSqliteAdapterArgs<"counted", object, unknown>> = {}) => {
  const raw = new DatabaseSync(":memory:");
  const run = async (sql: string, params: readonly unknown[]) => {
    raw.prepare(sql).run(...(params as SQLInputValue[]));
  };
  const all = async (sql: string, params: readonly unknown[]) =>
    raw.prepare(sql).all(...(params as SQLInputValue[])) as Record<string, unknown>[];
  const db: SqlDatabase = { run, all, write: (work) => work({ run, all, raw }) };
  let held = 0;
  const adapter = createSqliteAdapter({
    name: "counted",
    options: {},
    tablePrefix: "bounda_",
    acquire: () => {
      held += 1;
      return { db, raw };
    },
    release: async () => {
      held -= 1;
    },
    ...given,
  });
  return { adapter, raw, held: () => held };
};

describe("createSqliteAdapter", () => {
  it("brings what its host gives of the database's file, and nothing it does not", () => {
    const encryptedFile: EncryptedFile = {
      database: "main",
      open: () => Promise.reject(new Error("never opened here")),
    };
    const fileEncryption: FileEncryption = {
      database: "main",
      state: () => "current",
      refresh: async () => "current",
      settle: async () => "current",
    };
    expect(counted({ encryptedFile }).adapter.encryptedFile).toBe(encryptedFile);
    expect(counted({ fileEncryption }).adapter.fileEncryption).toBe(fileEncryption);
    const bare = counted().adapter;
    expect(Object.hasOwn(bare, "encryptedFile")).toBe(false);
    expect(Object.hasOwn(bare, "fileEncryption")).toBe(false);
  });

  it("takes the database for one that outlives the process unless told otherwise", () => {
    expect(Object.hasOwn(counted().adapter, "ephemeralKeys")).toBe(false);
  });

  it("discards the database through its host, where the host can", async () => {
    let discarded = 0;
    const discard = async (): Promise<void> => {
      discarded += 1;
    };
    const able = await counted({ discard }).adapter.createStorage();
    await able.discard?.();
    expect(discarded).toBe(1);
    const unable = await counted().adapter.createStorage();
    expect(Object.hasOwn(unable, "discard")).toBe(false);
  });

  it("hands back the connection of a call that ends, and of one that fails", async () => {
    const { adapter, raw, held } = counted();
    await adapter.migrate?.(["storage"]);
    expect(held()).toBe(0);
    await adapter.schemaVersions?.();
    expect(held()).toBe(0);
    await adapter.inspect?.();
    expect(held()).toBe(0);
    raw.close();
    await expect(adapter.schemaVersions?.()).rejects.toThrow();
    await expect(adapter.inspect?.()).rejects.toThrow();
    expect(held()).toBe(0);
  });
});
