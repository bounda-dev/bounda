import { describe, expect, it } from "vitest";
import { memory } from "../../memory/index.ts";
import { createMemoryTenantKeyStore } from "../../memory/tenant-key-store.ts";
import { indexKeysInMemory, tenancyInMemory, tenantKeysInMemory } from "./keys-to-read.ts";
import { keysToRead } from "./sources-to-read.ts";

const RECORD = { store: "s-1", keys: [], forgotten: null };
const AT = "2026-03-01T00:00:00.000Z";
const KEY = { fingerprint: "f-1", key: "k-1", kid: "kid-1" };

describe("keys no app has made yet, for one that only reads", () => {
  it("keeps in memory a tenant's record the store lacks, and no other", async () => {
    const held = createMemoryTenantKeyStore();
    await held.put("held", RECORD, null);
    const store = tenantKeysInMemory(keysToRead(held));
    expect(await store.get("new")).toBeNull();
    expect(await store.put("new", RECORD, null)).toBe(true);
    expect(await store.get("new")).toMatchObject(RECORD);
    expect(await held.get("new")).toBeNull();
    const { revision } = (await store.get("held")) ?? { revision: -1 };
    await expect(store.put("held", RECORD, revision)).rejects.toThrow(/only to be read/);
    await expect(store.remove("held", revision)).rejects.toThrow(/only to be read/);
    expect((await store.list({ cursor: null, limit: 10 })).tenants).toEqual(["held"]);
    await store.close?.();
  });

  it("keeps in memory whose a database is, and its key", async () => {
    const stored = await memory().createStorage();
    const tenancy = tenancyInMemory(stored.tenancy);
    const binding = { tenant: "acme", store: "s-1", boundAt: AT };
    expect(await tenancy.bind(binding)).toEqual({ ...binding, forgottenAt: null });
    expect(await tenancy.get()).toMatchObject(binding);
    expect(await stored.tenancy.get()).toBeNull();
    await tenancy.forget(AT);

    const keys = indexKeysInMemory(stored.indexKeys);
    expect(await keys.get()).toBeNull();
    expect(await keys.add(KEY as never, new Date(AT))).toEqual(KEY);
    expect(await keys.add({ ...KEY, kid: "kid-2" } as never, new Date(AT))).toEqual(KEY);
    expect(await keys.get()).toEqual(KEY);
    expect(await stored.indexKeys.get()).toBeNull();
  });
});
