import { defineConfig } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";

// A function of the tenant, on a store without keys that no app has started on.
export default defineConfig(() => ({ storage: { ...memory(), ephemeralKeys: undefined } }));
