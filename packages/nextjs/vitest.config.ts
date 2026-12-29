import { join } from "node:path";
import { configDefaults, defineConfig } from "vitest/config";
import { CheapestFirst } from "../../vitest.sequencer.ts";
import { TEST_TIMEOUT_MS } from "../../vitest.timeout.ts";

const source = (path: string): string => join(import.meta.dirname, "src", path);

export default defineConfig({
  resolve: {
    alias: {
      // What `withBounda` has Next.js do.
      "@bounda-dev/nextjs/registry": source("test-support/registry.ts"),
      "@bounda-dev/nextjs/config": source("test-support/config.ts"),
      // What Next.js does in the bundles of the server.
      "server-only": source("test-support/server-only.ts"),
    },
  },
  test: {
    name: "nextjs",
    setupFiles: [join(import.meta.dirname, "../../vitest.trace.ts")],
    sequence: { sequencer: CheapestFirst },
    include: ["src/**/*.test.ts"],
    // It runs the built package, where no mutant is.
    exclude: [
      ...configDefaults.exclude,
      ...(process.env.STRYKER_MUTATOR_WORKER === undefined ? [] : ["src/**/*.e2e.test.ts"]),
    ],
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
  },
});
