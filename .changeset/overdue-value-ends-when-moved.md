---
"@bounda-dev/core": minor
---

**A value past its retention when its field moves ends there, rather than starting the new category's.** Keep `address` in `offers` for 7 days, stop the worker for a month, and start code that marks it in `census`, kept 6 years: the worker moved every address to `census`, where it was kept 6 more years, though `offers` had let it go weeks before. It now destroys each value whose key was past its days when the database accepted the move, as it reaches it, in events, process states, scheduled commands and dead letters; the key stays until the retention forgets it. What counts is when the move was accepted, not when the worker gets there: a late walk still moves what was within its days, and a restored copy ends what the database ended. A restriction of the old category, activity the retention has not recorded yet, or a move that waited for an operator, which kept the old category as long as the new one, moves the value as before.
