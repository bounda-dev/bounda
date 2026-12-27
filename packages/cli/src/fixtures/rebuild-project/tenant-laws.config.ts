import { defineConfig, type ProjectTenants } from "@bounda-dev/core/config";
import { type MemoryAdapter, memory } from "@bounda-dev/core/memory";

// One store per tenant, kept for the process, for the tenants LAW_TENANTS names. The laws of each
// are those TENANT_LAWS gives by its name, as JSON, and every law of the app where it gives none.
const stores = new Map<string, MemoryAdapter>();

const storeOf = (tenant: string): MemoryAdapter => {
  const known = stores.get(tenant);
  if (known !== undefined) return known;
  const created = memory();
  stores.set(tenant, created);
  return created;
};

export const tenants: ProjectTenants = async () =>
  (process.env.LAW_TENANTS ?? "").split(",").filter((tenant) => tenant !== "");

export default defineConfig(({ tenant }) => ({
  storage: storeOf(tenant),
  runtime: {
    role: "all",
    personalData: {
      laws: ({ tenant: named }) => JSON.parse(process.env.TENANT_LAWS ?? "{}")[named],
    },
  },
}));
