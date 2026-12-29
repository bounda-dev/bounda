---
"@bounda-dev/react-router": patch
---

**A project that serves several tenants runs under `react-router dev`.** When `bounda.config.ts` exported a function of the tenant, the dev server lost everything the function returned, the storage first, so every request failed. Each tenant now gets its own configuration there, as in a build.
