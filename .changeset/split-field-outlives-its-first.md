---
"@bounda-dev/core": patch
---

**A field an upcast makes of another keeps its value for as long as its own category says.** Your event holds an `address` in `contact`, kept 30 days, and an upcast now repeats it as `billing`, in `invoices`, kept 6 years. While another field of that event waited for you to accept its move, the event stayed as it was stored, and the 30 days of `contact` destroyed the address for both. A forgetting of `contact` alone did the same when it came before the worker had rewritten the event, or a scheduled command. Now `billing` keeps its value in each case, and `address` goes. A restored backup follows its database in this too.
