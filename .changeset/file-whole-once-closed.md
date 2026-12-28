---
"@bounda-dev/sqlite": patch
---

**A SQLite file holds all its data as soon as the app closes it.** What the app had written last could stay in `app.db-wal` after `app.stop()`, until the process ended, and on Bun after it too: a copy of `app.db` alone, taken then, could be empty. To copy a file while the app runs, [`VACUUM INTO`](https://docs.bounda.dev/guides/backups/) is still the way.
