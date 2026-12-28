import { defineConfig } from "@bounda-dev/core/config";
import { memory } from "@bounda-dev/core/memory";

// What `bounda generate` reads. Each measurement brings its own storage: see src/target.ts.
export default defineConfig({ storage: memory() });
