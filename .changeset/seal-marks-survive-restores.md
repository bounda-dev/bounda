---
"@bounda-dev/core": minor
---

A read model in a database of its own is now rebuilt when the stream alone went back to a copy and the personal data backfill sealed for good again from there, as many times as before, whichever instance sealed: one whose code has no such read model, as in a rolling deploy, included. Before, the seals were counted, and those made again on the copy brought the count back to the one the table had been filled at, so the read model kept serving what was sealed, such as the email of a person forgotten before the field was marked. Each seal now draws a mark of its own, and a table keeps the marks of the seals it was filled after: a seal made again on a copy draws another, which leaves the table behind and rebuilds it.
