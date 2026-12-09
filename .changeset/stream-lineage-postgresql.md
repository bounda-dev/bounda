---
"@bounda-dev/postgresql": minor
---

The event store refuses an append holding an event whose aggregate type, id or version is not the stream's next, as the event store contract now checks.
