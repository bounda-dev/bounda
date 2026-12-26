---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": patch
"@bounda-dev/cli": patch
---

**A restored copy ends the values a move had ended in its database.** Keep `address` in `census`, move it to `contact`, kept 30 days, stop the worker for a year and deploy code that marks it in `census` again: the worker finds each address past its days in `contact` and destroys it. A copy from before those moves, started with that code, holds the address in `census`, where nothing was ever over, and kept it for years: the forget ledger told it the `contact` key was forgotten, not what the move had destroyed first. The same went for a copy whose field had moved on since, and for the scheduled commands and dead letters that hold the value.

The worker now records on the key, in the transaction that destroys the value, which move did it and which event or command held it, and the entry of the key's forgetting carries that in `endedMoves`, a new optional field of `ForgetLedgerEntry`. A copy that reads the entry destroys the same values, wherever their field is by then, when they were past their days by the activity it knows of. It remembers which moves it learned from the ledger, in an optional `fromLedger` of `AcceptedFieldPlace`: a database that accepted the move itself goes by its own walk, whatever an older backup started on the same ledger wrote, and only that database tells what the move ended: the backup, which learned of it from the ledger, records nothing. The database asks the ledger nothing more for it and keeps no row. An entry without the field, as every earlier version writes, is applied as before, and `bounda forget-ledger stranded`, `apply` and `bounda forget --from` carry it.

What the ledger does not hold yet a copy cannot learn: one restored between the move and that forgetting, seconds unless the ledger is down, keeps the value. Nor does the ledger say which database wrote an entry. One case is left where a copy loses what it kept before: a backup started beside its database accepts the move itself, because the ledger was down while the database moved the field or the database never did, and ends a value of a person active since that backup. An older backup restored later ends it too.

The SQL databases and ledgers gain a column each as they migrate. A storage adapter of your own stops type-checking until its `personalKeys` has `noteEnded`, a new method of `PersonalKeyStore`: add it, and hand what it noted back in `endedMoves`. A ledger of your own keeps `endedMoves` as appended. `personalKeyStoreContract` and `forgetLedgerContract` test both.
