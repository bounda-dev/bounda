import { defineConfig } from "@bounda-dev/core/config";
import { type MemoryAdapter, memory } from "@bounda-dev/core/memory";

// One configuration for every tenant, on a store without keys, as a database is: another for each
// name in ONE_STORE.
const stores = new Map<string, Omit<MemoryAdapter, "ephemeralKeys">>();

const storeOf = (name: string): Omit<MemoryAdapter, "ephemeralKeys"> => {
  const known = stores.get(name);
  if (known !== undefined) return known;
  const { ephemeralKeys: _, ...created } = memory();
  stores.set(name, created);
  return created;
};

const base = memory();

export default defineConfig({
  storage: {
    ...base,
    ephemeralKeys: undefined,
    createStorage: () => storeOf(process.env.ONE_STORE ?? "").createStorage(),
    readOnly: () => ({
      ...storeOf(process.env.ONE_STORE ?? "").readOnly(),
      ephemeralKeys: undefined,
    }),
  },
});
