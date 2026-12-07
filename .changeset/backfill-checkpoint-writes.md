---
"@bounda-dev/core": patch
---

The personal-data backfill seals and reports exactly what it did before; only how often it writes its own checkpoint rows changes. Every pass tries to record when the first pass under its marks ran, which does nothing once the row is there; the note of the earliest event left in an older shape is written at every batch that leaves one, and the row of its pass through the stores is removed after every batch it reseals, where each first read whether the write was needed.
