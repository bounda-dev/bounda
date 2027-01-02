---
"@bounda-dev/core": patch
---

**A command no longer stores a value redacted while it ran.** A command that had loaded its aggregate when `redact` resolved could still store the old value in a new event, or remember it in the answer kept under its idempotency key, and a snapshot being taken then could bring it back for the commands after it. Now nothing decided on the old value is stored: the command runs again with the same `idempotencyKey`, on a state where the field is `null`, and the snapshot is taken again. A command on an aggregate with personal data reads the position of the last event once more as it loads, and again as it stores.
