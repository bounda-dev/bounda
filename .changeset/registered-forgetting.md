---
"@bounda-dev/cli": minor
---

`bounda generate` declares `ForgettingReadModel` in `.bounda/types.ts`, the read models a projection of which is handed `PersonalDataForgotten` by the values of its `on` it read, and registers them as `forgettingReadModels`, so `defineConfig` asks for a forget ledger as the start does, an `on` written without `as const` included.
