import { describe, expect, it } from "vitest";
import type { Adapter } from "../../adapter/adapter.ts";
import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { TenantKeyStore } from "../../adapter/storage/tenant-key-store.ts";
import type { Config } from "../../config/types.ts";
import { ReadOnlyError } from "../../contracts/errors.ts";
import { memory } from "../../memory/index.ts";
import { defineForgetLedger, type ForgetLedgerSource } from "../personal-data/forget-ledger.ts";
import { masterKey } from "../personal-data/master-key.ts";
import { defineTenantKeyStore, type TenantKeySource } from "../personal-data/tenant-key-source.ts";
import { readOnlyConfig } from "./read-only.ts";

const TENANT = "default";
const AT = "2026-03-01T00:00:00.000Z";
const FENCE = { state: "open", token: "t" } as const;
const refused = { name: ReadOnlyError.name };

const ownLedger = (): ForgetLedgerSource => {
  const base = memory();
  return defineForgetLedger(async ({ tenant }) => {
    const store = await base.createForgetLedger({ tenant });
    return { ...store, forTenant: (other: string) => base.createForgetLedger({ tenant: other }) };
  });
};
const ownKeys = (): TenantKeySource => defineTenantKeyStore(() => memory().createTenantKeyStore());

const ledgerOf = async (source: ForgetLedgerSource): Promise<ForgetLedger> =>
  source.kind === "bounda-adapter"
    ? (source as Adapter).createForgetLedger({ tenant: TENANT })
    : source.create({ tenant: TENANT, env: {} });
const keysOf = async (source: TenantKeySource): Promise<TenantKeyStore> =>
  source.kind === "bounda-adapter"
    ? (source as Adapter).createTenantKeyStore()
    : source.create({ env: {} });

const refusesLedger = async (store: ForgetLedger): Promise<void> => {
  await expect(store.append([])).rejects.toMatchObject(refused);
  await expect(store.raiseMark("m", { value: 1, raisedAt: AT })).rejects.toMatchObject(refused);
  await expect(store.clear()).rejects.toMatchObject(refused);
  await expect(store.fence.set(FENCE)).rejects.toMatchObject(refused);
  expect(await store.read({ limit: 1 })).toEqual([]);
};

const refusesKeys = async (store: TenantKeyStore): Promise<void> => {
  await expect(store.put(TENANT, {} as never, null)).rejects.toMatchObject(refused);
  await expect(store.remove(TENANT, 1)).rejects.toMatchObject(refused);
  expect(await store.get(TENANT)).toBeNull();
};

describe("a configuration opened only to be read", () => {
  it.each([
    ["an adapter", memory, memory],
    ["a store of the app's own", ownLedger, ownKeys],
  ] as const)("refuses every write to the stores it names, each %s", async (_, ledger, keys) => {
    const config: Config = {
      storage: memory(),
      runtime: {
        role: "worker",
        personalData: {
          keyWrapper: masterKey({ from: "MASTER" }),
          tenantKeys: keys(),
          formerTenantKeys: [keys()],
          forgetLedger: { store: ledger(), reconcileEvery: "1m" },
          formerForgetLedgers: [ledger()],
        },
      },
    };
    const { runtime } = readOnlyConfig(config);
    expect(runtime).toMatchObject({
      role: "worker",
      personalData: { forgetLedger: { reconcileEvery: "1m" } },
    });
    const named = runtime?.personalData;
    for (const source of [named?.forgetLedger?.store, ...(named?.formerForgetLedgers ?? [])]) {
      await refusesLedger(await ledgerOf(source as ForgetLedgerSource));
    }
    for (const source of [named?.tenantKeys, ...(named?.formerTenantKeys ?? [])]) {
      await refusesKeys(await keysOf(source as TenantKeySource));
    }
    expect(named?.formerForgetLedgers).toHaveLength(1);
    expect(named?.formerTenantKeys).toHaveLength(1);
  });

  it("refuses the writes to another tenant's ledger reached through the app's own", async () => {
    const { runtime } = readOnlyConfig({
      storage: memory(),
      runtime: { personalData: { forgetLedger: { store: ownLedger() } } },
    } as Config);
    const store = await ledgerOf(runtime?.personalData?.forgetLedger?.store as ForgetLedgerSource);
    await refusesLedger((await store.forTenant?.("other")) as ForgetLedger);
  });

  it("refuses the writes of a database in memory and of what comes with it", async () => {
    const used = memory();
    await used.createStorage();
    const storage = readOnlyConfig({ storage: used }).storage as Adapter;
    const opened = await storage.createStorage();
    await expect(opened.fence.set(FENCE)).rejects.toMatchObject(refused);
    await expect(opened.transact(async () => undefined)).rejects.toMatchObject(refused);
    await expect(opened.tenancy.forget(AT)).rejects.toMatchObject(refused);
    await refusesLedger(await ledgerOf(storage.ephemeralForgetLedger as ForgetLedgerSource));
    await refusesKeys(await keysOf(storage.ephemeralKeys?.tenantKeys as TenantKeySource));
  });

  it("opens one adapter named twice once", () => {
    const shared = memory();
    const { storage, readModels } = readOnlyConfig({
      storage: shared,
      readModels: { orders: shared },
    });
    expect(readModels?.orders).toBe(storage);
  });
});
