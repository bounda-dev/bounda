---
"@bounda-dev/core": minor
---

**A policy or a process is no longer given a value already redacted.** With several events of a person waiting, a `redact` that resolved while the handler ran on one of them did not reach the next ones, already read: the handler was given the old value, and could send it out. Now it is given `null`. If a value is redacted while the handler it was given to runs, nothing that run decided is stored, and the handler runs again with the same `idempotencyKey`.

**If someone's data was redacted while a policy or a process had events of theirs waiting**, look, once you have upgraded, in what `exportPersonalData` gives of them for the old value and for any text made from it, and `redact` it in each event that still holds it. If a scheduled command holds it, look again once that command has run.
