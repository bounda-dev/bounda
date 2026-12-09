import { defineConfig } from "vitest/config";
import { BalancedShards } from "./vitest.sequencer.ts";

export default defineConfig({
  test: {
    projects: ["packages/*", "examples/*", ".github/scripts"],
    passWithNoTests: true,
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
