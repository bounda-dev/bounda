---
"@bounda-dev/core": patch
---

**A backup running beside its database no longer makes it forget someone before their time.** Start last month's backup next to the live database, on the same forget ledger. The backup knows nothing of the last weeks, so its retention forgets a customer who has been active since, and writes that in the ledger. The live database ignored that entry only while the customer was within their days at the moment it read it. When it read it later, as after days stopped, it applied it, though the customer had been well within their days when it was written: a value whose field you had moved to a category kept longer was destroyed instead of moved.

A forgetting the retention made is now judged as of when it was made, or as of now when a clock running ahead dated it later, always by all the activity the database holds. What falls due after that is left to the database's own retention, which ends it at its next sweep. A forgetting a person asked for is applied as before, and so is an entry that does not record when it was made. `bounda forget-ledger stranded`, `prune` and `apply` judge it the same way.
