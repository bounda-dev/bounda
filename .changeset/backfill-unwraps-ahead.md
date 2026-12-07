---
"@bounda-dev/core": patch
---

The personal-data backfill unwraps the keys of each person, and of whoever the state of their process letters names, before it opens the transaction that seals their records again, where it had come to unwrap them inside it. A store that runs its transactions one at a time, behind the append lock on PostgreSQL, waits again on one person's seals at most, never on a remote key service, but for the one wrap a person without a key needs. Every key they hold is unwrapped, those a reseal superseded and has not destroyed yet included, so a key of theirs that does not unwrap stops the walk at that person before the transaction opens, whether or not the batch seals under it.
