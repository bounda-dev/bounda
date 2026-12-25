---
"@bounda-dev/core": patch
"@bounda-dev/postgresql": patch
"@bounda-dev/cli": patch
---

**A restored copy ends the values a move had ended in its database.** Keep `address` in `census`, move it to `contact`, kept 30 days, stop the worker for a year and deploy code that marks it in `census` again: the worker finds each address past its days in `contact` and destroys it. A copy from before those moves, started with that code, holds the address in `census`, where nothing was ever over, and kept it for years: the forget ledger told it the `contact` key was forgotten, not what the move had destroyed first. The same went for a copy whose field had moved on since, and for the scheduled commands and dead letters that hold the value.

The worker now records on the key, in the transaction that destroys the value, which move did it and which event or command held it, and the entry of the key's forgetting carries that in `endedMoves`, a new optional field of `ForgetLedgerEntry`. A copy that reads the entry destroys the same values, wherever their field is by then. The database asks the ledger nothing more for it and keeps no row. An entry without the field, as every earlier version writes, is applied as before, and `bounda forget-ledger stranded`, `apply` and `bounda forget --from` carry it.

What the ledger does not hold yet a copy cannot learn: one restored between the move and that forgetting, seconds unless the ledger is down, keeps the value.

The SQL databases and ledgers gain a column each as they migrate. A storage adapter of your own adds `noteEnded` to its `personalKeys`, and hands what it noted back in `endedMoves`; a ledger of your own keeps `endedMoves` as appended. `personalKeyStoreContract` and `forgetLedgerContract` test both.
