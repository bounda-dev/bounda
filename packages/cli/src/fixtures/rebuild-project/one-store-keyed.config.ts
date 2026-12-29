import { defineConfig, defineTenantKeyStore, masterKey } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";

const keys = memory().createTenantKeyStore();

// One configuration for every tenant, with keys, on a store that no app has started on.
export default defineConfig({
  storage: { ...memory(), ephemeralKeys: undefined },
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "ONE_STORE_MASTER" }),
      tenantKeys: defineTenantKeyStore(() => keys),
    },
  },
});
