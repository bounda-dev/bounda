---
"@bounda-dev/core": patch
---

**A restored backup forgets a person again in the order they asked.** Someone asks to be forgotten, you then move `address` to a category the law keeps, they come back, and later they ask again. If the forget ledger heard of the first forgetting after the second, because it was down when that one committed, or if you had moved the ledger to another store in between, a backup restored from before both applied the second one first. It kept the old address, which the database had destroyed, as the law had it keep the new one. Now the copy destroys it too.

The former ledgers are read together with the one in force, each entry in the turn its ledger took it. A copy also reads the person's entries once for each forgetting it lacks: a ledger of your own that ignores `personId` in `read` is read whole each time, so filter by it if yours holds many entries.
