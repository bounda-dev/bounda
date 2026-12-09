---
"@bounda-dev/postgresql": minor
---

The storage migration 19 adds `schema_version` to `bounda_scheduled_commands`, 1 for the commands stored before, and `schema_version` and `scheduled_at` to `bounda_dead_letters`, none for the letters filed before: the schema version a scheduled command's payload was written in, which the scheduler keeps as part of the command, and when the command of a scheduled letter was scheduled. Stop every instance of the previous version before migrating, as for any release that migrates. The scheduler and the dead letter store write a payload rewritten in its current shape with its schema version.
