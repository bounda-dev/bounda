---
"@bounda-dev/core": patch
---

**A copy restored from before the last move of a field ends where the database did, when the code moves the field again.** Move `address` from `offers`, kept 7 days, to `census`, kept 6 years, and let the worker take every value there. Then deploy code that marks it in `contact`, kept 30 days: the database keeps the address in `census` and asks you to accept the move. A copy from before the first move, started with that code, never heard the worker had gone that far: it took the address from `offers` straight to `contact`, asked nothing, and destroyed it 30 days later. The forget ledger was told how far a walk went only with the next change of the declaration, so the last one was missing.

The ledger is now told as each walk ends: one mark for each field that moved, none for a database that moves nothing. A ledger that is down then is told on a later pass, which the app logs once, and so is one a process stopped before telling, or one written before this release, as soon as the database runs again. Until it is told, a copy restored judges those values where it holds them, as before.

The ledger tells where a walk took a value, not what that walk ended: a value whose days in `offers` were already over when the database accepted the move, which its walk ended, the copy takes to `census` and keeps there.

A walk that had left events in an older shape when a change of the declaration was accepted, and went through them since, now tells the ledger it left none: a copy no longer takes its values as if that walk were half way.
