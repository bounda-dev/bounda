---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": patch
"@bounda-dev/cli": patch
---

**A backup restored after a field changed category keeps and forgets what its database did.** Move `address` from `contact`, kept 30 days, to `invoices`, kept 6 years, and restore a backup from before the move: the restored database knew nothing of it, so it could destroy an address the law keeps, or keep one its database had destroyed. It now learns from the [forget ledger](https://docs.bounda.dev/personal-data/forget-ledger/) where the worker had brought each value and which ones a move had ended, and goes by that. That includes a backup taken while the worker was moving the values, one from before the field was marked personal, and the values in process states, scheduled commands and dead letters.

It needs a forget ledger, kept apart from the database: without one, nothing tells a backup what happened since. What a ledger that was down has not been told yet, a restored backup cannot know either. Not every case is covered; some of those left are in [what a move had ended](https://docs.bounda.dev/personal-data/ledger-entries/#what-a-move-had-ended) and [what a move had kept](https://docs.bounda.dev/personal-data/ledger-entries/#what-a-move-had-kept).

A restored database whose values belong in a category the code neither declares nor retires refuses to start with a `ConfigurationError`, as the one it was taken from does.

**A storage adapter of your own** stops type-checking until its `personalKeys` has `noteEnded`: hand what it noted back in `endedMoves`. **A forget ledger of your own** keeps `endedMoves` in an entry, and `ended` and `endedOwn` in a mark, as they were given. `personalKeyStoreContract` and `forgetLedgerContract` test both.
