---
"@bounda-dev/core": patch
---

**A copy taken while the worker was moving a field ends where the database did, when the code moves the field again.** Move `address` from `offers`, kept 7 days, to `census`, kept 6 years, and take a backup while the worker is half way. The worker finishes; then you deploy code that marks the address in `contact`, kept 30 days, and the database keeps every address in `census` and asks you to accept the move. The copy, started with that code, took the addresses the worker had not reached at backup time from `offers` straight to `contact`, with no question, and destroyed them 30 days later.

A start now reads from the forget ledger how far the walk of a field went when the database holds that field with values left behind, or with events left in an older shape. Where the ledger tells further than the database, or as far with no event left, the database is a copy from during that walk: it takes those values where the walk went, judged as the walk judged them, and asks what the database asks. It does so once: a start that finds them on their way leaves the walk where it was, on a Durable Object that starts at every wake too. A database that went on is never taken for a copy, since it tells the ledger only what it has noted itself, and a start with no walk cut half way reads nothing more than before.
