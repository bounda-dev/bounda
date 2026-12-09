---
"@bounda-dev/postgresql": minor
---

The storage migration 18 adds `bounda_lineage_names`, empty, where every start records the names of each event type with the identity they share, and the event store reads and records them with `lineageNames()` and `recordLineage()`. Stop every instance of the previous version before migrating, as for any release that migrates.
