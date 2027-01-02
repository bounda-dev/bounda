---
"@bounda-dev/core": minor
---

**A command no longer stores a value redacted while it ran.** A command that had loaded its aggregate when `redact` resolved could still store the old value in a new event, or remember it in the answer kept under its idempotency key, and a snapshot being taken then could bring it back for the commands after it. Now nothing decided on the old value is stored: the command runs again with the same `idempotencyKey`, on a state where the field is `null`, and the snapshot is taken again. A command on an aggregate with personal data reads the position of the last event once more as it loads, and again as it stores.

**If you take snapshots and have redacted anything**, raise [`snapshot.version`](https://docs.bounda.dev/concepts/long-streams/#what-a-snapshot-is-valid-for) of each aggregate that had data redacted, once, as you upgrade. A snapshot taken during a redaction on the version before still gives commands the old value, and redacting the field again does not remove it.

**If someone's data was redacted while a command of theirs ran, or you take snapshots**, look, once you have upgraded, in what `exportPersonalData` gives of them for the old value and for any text made from it, and `redact` it in each event that still holds it.
