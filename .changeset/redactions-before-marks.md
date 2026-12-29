---
"@bounda-dev/core": patch
---

**What you redacted stays redacted in a backup from before you marked the field.** You store an address in a field not marked personal and take a backup. Later you mark the field, and redact the address of someone who says it is wrong. Restoring that backup brought the address back for good, in queries and exports, when the event had no other personal field by then. Now the redaction is applied again as the app starts, and the rest of the event is left as it was.
