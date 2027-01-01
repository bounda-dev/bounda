---
"@bounda-dev/core": patch
---

**A policy or a process is no longer given the data of someone already forgotten.** With several events of a person waiting, a `forget` that resolved while the handler ran on one of them did not reach the next ones, already read: the handler was given their personal fields in the clear, and could send them out. Now it is given those fields as `null`.

**The dead letter of a handler that fails on an event whose person was forgotten as it ran says why it failed.** Its error message could not be read.
