import type { IndexKeyStore } from "../../adapter/storage/index-key-store.ts";
import type { StoredPersonalKey } from "../../adapter/storage/personal-key-store.ts";
import type { Tenancy, TenancyStore } from "../../adapter/storage/tenancy-store.ts";
import type {
  TenantKeyStore,
  VersionedTenantKeyRecord,
} from "../../adapter/storage/tenant-key-store.ts";

// What an app makes of its tenant's keys the first time it starts, as on a database deployed before
// its configuration named a key wrapper, is made by one that only reads too, and kept in memory: it
// opens nothing stored, so whatever is in the clear is read, and nothing else is.

export interface TenantKeysInMemoryFunction {
  (store: TenantKeyStore): TenantKeyStore;
}

// Only a record the store lacks: any other write is the store's to refuse.
export const tenantKeysInMemory: TenantKeysInMemoryFunction = (store) => {
  const made = new Map<string, VersionedTenantKeyRecord>();
  return {
    get: async (tenant) => (await store.get(tenant)) ?? made.get(tenant) ?? null,
    put: async (tenant, record, expected) => {
      if (expected !== null) return store.put(tenant, record, expected);
      made.set(tenant, { ...record, revision: 0 });
      return true;
    },
    remove: (tenant, expected) => store.remove(tenant, expected),
    list: (args) => store.list(args),
    close: async () => store.close?.(),
  };
};

export interface TenancyInMemoryFunction {
  (store: TenancyStore): TenancyStore;
}

export const tenancyInMemory: TenancyInMemoryFunction = (store) => {
  let bound: Tenancy | null = null;
  return {
    get: async () => bound ?? store.get(),
    bind: async (tenancy) => {
      bound = { ...tenancy, forgottenAt: (await store.get())?.forgottenAt ?? null };
      return bound;
    },
    forget: (at) => store.forget(at),
  };
};

export interface IndexKeysInMemoryFunction {
  (store: IndexKeyStore): IndexKeyStore;
}

export const indexKeysInMemory: IndexKeysInMemoryFunction = (store) => {
  let made: StoredPersonalKey | null = null;
  const get = async (): Promise<StoredPersonalKey | null> => (await store.get()) ?? made;
  return {
    ...store,
    get,
    add: async (key) => {
      const held = await get();
      made ??= key;
      return held ?? made;
    },
  };
};
