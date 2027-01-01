---
"@bounda-dev/core": patch
---

**A policy or a process is no longer given a value already redacted.** With several events of a person waiting, a `redact` that resolved while the handler ran on one of them did not reach the next ones, already read: the handler was given the old value, and could send it out. Now it is given `null`. If a value is redacted while the handler it was given to runs, nothing that run decided is stored, and the handler runs again with the same `idempotencyKey`.
