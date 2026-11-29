import { defineConfig, defineTenantKeyStore, masterKey } from "@bounda-dev/core/config";
import { type MemoryAdapter, memory } from "@bounda-dev/core/memory";

// One store per tenant, kept for the process. Every tenant's configuration builds anew the
// definitions of two tenant key stores that give their storeId: the one its key is in, and the one
// it was in before, among formerTenantKeys.
const stores = new Map<string, MemoryAdapter>();
const currentKeys = memory().createTenantKeyStore();
const formerKeys = memory().createTenantKeyStore();

const storeOf = (tenant: string): MemoryAdapter => {
  const known = stores.get(tenant);
  if (known !== undefined) return known;
  const created = memory();
  stores.set(tenant, created);
  return created;
};

export const tenants = async () =>
  (process.env.FORMER_REACH ?? "").split(",").filter((tenant) => tenant !== "");

export default defineConfig(({ tenant }) => ({
  storage: storeOf(tenant),
  runtime: {
    role: "all",
    personalData: {
      keyWrapper: masterKey({ from: "FORMER_MASTER" }),
      tenantKeys: defineTenantKeyStore(() => currentKeys),
      formerTenantKeys: [defineTenantKeyStore(() => formerKeys)],
    },
  },
}));
