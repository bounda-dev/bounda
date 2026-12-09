---
"@bounda-dev/postgresql": minor
---

The storage migration 20 adds `by` to `bounda_restrictions`, empty for the rows there, and keys the table by it: each restriction keeps the id of the event of the change that made it. Stop every instance of the previous version before migrating, as for any release that migrates.
