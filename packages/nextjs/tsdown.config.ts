import { defineConfig } from "tsdown";

export default defineConfig({
  entry: [
    "src/index.ts",
    "src/server.ts",
    "src/instrumentation.ts",
    "src/vercel.ts",
    "src/registry.ts",
    "src/config.ts",
    "src/version-loader.ts",
  ],
  tsconfig: "tsconfig.build.json",
  unbundle: true,
  dts: true,
  platform: "node",
  // `withBounda` points these at the project's own files by their name.
  deps: { neverBundle: ["@bounda-dev/nextjs/registry", "@bounda-dev/nextjs/config"] },
  fixedExtension: false,
  publint: true,
  attw: true,
});
