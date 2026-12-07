import { defineConfig } from "vitest/config";
import { CheapestFirst } from "../../vitest.sequencer.ts";
import { TEST_TIMEOUT_MS } from "../../vitest.timeout.ts";

export default defineConfig({
  test: {
    name: "core",
    include: ["src/**/*.test.ts"],
    testTimeout: TEST_TIMEOUT_MS,
    hookTimeout: TEST_TIMEOUT_MS,
    typecheck: { enabled: false },
    sequence: { sequencer: CheapestFirst },
  },
});
