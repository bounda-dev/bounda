import { defineConfig } from "vitest/config";
import { BalancedShards } from "./vitest.sequencer.ts";

// Locally, a run takes a share of the cores, BOUNDA_TEST_WORKERS (a count or a share) to change it,
// so several sessions on one machine do not starve each other into timeouts. CI keeps Vitest's own.
const maxWorkers = process.env.CI ? undefined : (process.env.BOUNDA_TEST_WORKERS ?? "50%");

export default defineConfig({
  test: {
    projects: ["packages/*", "examples/*", "docs", "benchmarks", ".github/scripts", "scripts"],
    passWithNoTests: true,
    ...(maxWorkers === undefined ? {} : { maxWorkers }),
    sequence: { sequencer: BalancedShards },
    coverage: {
      provider: "v8",
      include: ["packages/*/src/**"],
      exclude: ["**/*.test.ts", "**/test-types/**"],
      reporter: ["text-summary", "json-summary", "html"],
      // Coverage must not decrease: these sit just under the whole suite's figures, the margin
      // for the few branches whose coverage depends on timing. Raise them when coverage rises.
      thresholds: {
        lines: 99.1,
        statements: 98.9,
        functions: 98.0,
        branches: 97.0,
      },
    },
  },
});
