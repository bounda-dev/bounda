---
"@bounda-dev/core": minor
---

Count a restore once when another instance counted it with fewer restores than this one read, as a count made while the ledger could not say the latest takes: the count made later is that instance's, and this one joins it instead of counting the same copy again. On a ledger whose reads lag, a copy taken before a recount that the instance read further along is still counted when the generation first goes past a mark left behind: what the instance read is compared with the database as the copy left it.

An instance that moved the generation past a mark left behind keeps that generation as the one it read: a stop no longer raises the one before, which a start on a ledger whose reads lag read as a value raised before a lower one, a restore nobody made. A stop after another instance counted since this one read raises the generation the database holds, not the one it read.

`bounda forget-ledger prune` (`pruneTenantForgetLedger`) reads the ledger in the order it took its writes, as the reconciliation does: it read it by time, so a forgetting that landed late, timed before what the database's reconciliation had already applied, read as applied and was removed before the database applied it. It now also removes a commit the database lacks that nothing applies once the latest restore the database counted tells it, which reading by landing would otherwise keep past `keepFor`.

A worker's pass runs its periodic reconciliation first, before it claims a scheduled command or the retention forgets anyone: a restore the forget ledger tells is declared and handled before then, and an event the pass appended no longer hides the position an intention says the database had reached.
