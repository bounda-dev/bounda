---
"@bounda-dev/core": patch
---

`rotateTenantKey({ reseal: true })` keeps redacted what a redaction sealed for good. The reseal writes such a value again as `null` under a key no one keeps, as it writes a forgotten one, and it wrote it as forgotten: the exports of the person and of the tenant stopped listing its field in `redacted`, the same held for a field of a process's state and for a dead letter's text, and in an event stored in an older shape, a field the current shape makes of the redacted one read what its upcaster makes of `null` (`address: " Bilbao"` from a redacted `street`), in the export and the read models, and kept it once the event is written in its current shape.
