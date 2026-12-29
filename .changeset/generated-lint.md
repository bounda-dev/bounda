---
"@bounda-dev/cli": patch
---

The files `bounda generate` writes turn ESLint and Biome off for themselves, so `eslint .` passes in a project from `create-next-app` without editing its configuration.
