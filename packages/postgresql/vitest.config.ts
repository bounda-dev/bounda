import { defineConfig } from "vitest/config";
import { CheapestFirst } from "../../vitest.sequencer.ts";

export default defineConfig({
  test: {
    name: "postgresql",
    include: ["src/**/*.test.ts"],
    globalSetup: ["src/test-support.ts"],
    testTimeout: 30_000,
    hookTimeout: 120_000,
    sequence: { sequencer: CheapestFirst },
  },
});
