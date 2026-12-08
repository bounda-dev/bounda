---
"@bounda-dev/core": minor
---

The ids a test app hands out go on where its store leaves them: every `createTestApp` over one adapter hands out ids of one sequence, and each starts past the last `id-<n>` the store's events, scheduled commands and dead letters hold, a file reopened through another adapter included. Two test apps over one persistent store, a restart test's, no longer collide on the events' ids. **Breaking:** a test app over an adapter an earlier one wrote no longer starts at `id-1`.
