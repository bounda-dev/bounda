---
"@bounda-dev/core": minor
---

The app's forget ledger reconciliation reads every store the configuration names among `runtime.personalData.formerForgetLedgers`, after the ledger in force, at the start, at the periodic pass and wherever it finds a restore, and applies what the database lacks as it does for the ledger in force: a restored copy no longer keeps data whose forgetting, restriction, redaction or disclosure only a former ledger holds, and a Durable Object applies them with no command.

- Each former store is read by landing from the row the database keeps of where it last read that store (`forget-ledger:landed@<store>`), which a copy brings back; a store whose reads lag is read again its delay after its first read and after each restore found, which renews its row first; a ledger without `readLanded` is read whole. Reading one never moves the database's own cursors of the ledger in force.
- The app opens each former store when its reconciliation first reads it and closes it when it stops. One that cannot be opened or read fails the reconciliation once the others are read, held and tried again, and fails the start of a strict ledger. A committed entry a former store holds that the database lacks tells a restore, counted once though the ledger in force holds a copy of it.
- A configuration that names former ledgers and no `forgetLedger` is reconciled too, with the defaults of a ledger.
- `bounda forget-ledger stranded`, `listStrandedForgetLedgerEntries` and `bounda forget-ledger prune --all-tenants` no longer call stranded an entry of a store the tenant's configuration names among `formerForgetLedgers` that its reconciliation reads there.
- `expectForgotten` checks the former stores an app opened are cleared once a forgotten tenant's recipients are told.
- `RestoreTarget` of `restoreContract` takes `formerForgetLedger`, another store of the kind of `forgetLedger`, and the contract checks a forgetting kept only there is applied to a copy restored before it, at the start and under a running app, also when its reads lag.
- The periodic reconciliation prunes each former store that prunes (SQLite, libSQL, PostgreSQL, a keeper) past `forgetLedger.keepFor`, as `bounda forget-ledger prune` prunes a ledger the database reads, each prune recorded as `pruneForgetLedger`. Its `detail`, and the result of `pruneTenantForgetLedger`, take `former`: whether the configuration names the store among `formerForgetLedgers`.
- `bounda forget-ledger stranded`, `listStrandedForgetLedgerEntries` and `bounda forget-ledger apply` work for a configuration that names former ledgers and no ledger in force.
