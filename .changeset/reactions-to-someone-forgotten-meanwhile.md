---
"@bounda-dev/core": patch
---

**A policy or a process no longer stores what it read of someone who is forgotten while its handler runs.** If the handler gave a command a personal field of the event, or of what a port returned, or copied it into the process's state, it was stored after the forgetting under a new key, and could be read again. Now nothing of that run is stored: the handler runs again, with the same `idempotencyKey`, on the event as the forgetting left it, where the field is `null`.

**If someone was forgotten while a policy or a process handled an event of theirs**, forget them again after you upgrade: it also reaches what was stored then.
