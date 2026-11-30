import { defineConfig } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";

// A store of its own, so what the recipients registry discloses stays out of the other tests'.
export default defineConfig({ storage: memory(), runtime: { role: "all" } });
