---
"@bounda-dev/core": minor
---

A lift, or the announcement of one, that the forget ledger read committed is committed again from the copy the reconciliation carries of it once the entry itself is gone. The copy, written while the entry waited for code that could apply what came before it in the ledger, was an intention that did not say the lift had committed, and a lift is never committed again from an intention: the person stayed restricted for good. The copy is still an intention, which tells no restore, and now names the entry with `appliedAgain.committed: true` when the ledger read it committed; the record of an entry applied again by hand names it the same way. What is applied again of either is decided as for that entry.

A forget ledger of your own keeps `appliedAgain` as it is appended, its `committed` included, and reads it back with `ledgerAppliedAgainOf`, which now gives `committed` when it is `true`; the contract in `@bounda-dev/core/adapter/testing` checks it. One that drops it reads such a copy as before, so the lift is not committed again, and nothing is committed that should not be. The SQL ledgers of `@bounda-dev/sqlite`, `@bounda-dev/postgresql` and `@bounda-dev/cloudflare` keep it with no migration.
