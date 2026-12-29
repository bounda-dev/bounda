---
"@bounda-dev/cli": minor
"create-bounda": patch
---

**`tsconfig.json` needs nothing for Bounda.** The generated files needed `.bounda/**/*` in its `include` and, unless your own code imports with `.ts`, `allowImportingTsExtensions`. Now each `+types` file leads TypeScript to them, so a project that includes `app/` has the types as it is, one from `create-next-app` too. You can remove both lines, unless your own imports end in `.ts`, or the project is `composite`, which has to include `.bounda/**/*`. If `tsc` writes the JavaScript you run, keep `rewriteRelativeImportExtensions`.
