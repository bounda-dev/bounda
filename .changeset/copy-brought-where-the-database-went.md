---
"@bounda-dev/core": minor
---

**Forgetting the category a field left no longer destroys what a scheduled command or a dead letter holds of it.** Move a command's `address` from `contact` to `invoices` and forget `contact` before the worker has sealed again the commands that wait: only the events' values were moved first, so the address the law keeps for 6 years in `invoices` was destroyed in every command scheduled and every dead letter. They move first now as well, when the forgetting is the retention's, and when a restore applies it again.

That also changes what a forgetting leaves listed. One that came after the worker had walked the events of a move, and before it walked the commands, left the command listed until it was due, when it was dropped unrun, and the dead letter in `deadLetters` without its address. Both go at the forgetting now, counted in `cancelledCommands` and `removedDeadLetters`. And once the days of a category end, they end in the commands and dead letters of a move accepted into it, where a worker that had stopped half way left them in the category before.

**A copy restored from before a field moved ends where the database did, and asks what it asked.** Move `address` from `contact`, kept 30 days, to `archive`, kept 10 years, and then to `offers`, kept 7 days: the database keeps it in `archive` until you accept the second move. A copy from before both never knew of `archive`, so it asked to take the address from `contact`, and lost it once those 30 days were over. The forget ledger tells where the worker had brought the values, so a copy now takes them there first, those of scheduled commands and dead letters included, and goes on from there. Where the worker had stopped half way, each value goes where it was, and a forgetting applied again ends only what it ended then. So does one the retention made: a value whose days ended in a category the copy never had it in is ended there too. Its first walk reads each event twice for that.

A copy whose values belong in a category the code neither declares nor retires now refuses to start with a `ConfigurationError`, as the database it was taken from already did.
