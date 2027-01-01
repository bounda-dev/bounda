---
"@bounda-dev/core": patch
---

**A policy or a process is no longer given the data of someone already forgotten.** With several events of a person waiting, a `forget` that resolved while the handler ran on one of them did not reach the next ones, already read: the handler was given their personal fields in the clear, and could send them out. Now it is given those fields as `null`.

**The dead letter of a handler that fails on an event whose person was forgotten as it ran says why it failed.** Its error message could not be read.

**The dead letter of an event that waited behind a failure is forgotten with everyone its handler had read.** When a process failed again on an event it had kept waiting, with an error that quoted its state or what a command of it had read of someone else, the message could still be read after that person was forgotten. Letters filed before you upgrade keep their message.
