import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    name: "benchmarks",
    include: ["src/**/*.test.ts"],
  },
});
