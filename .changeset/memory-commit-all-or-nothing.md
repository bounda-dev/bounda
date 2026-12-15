---
"@bounda-dev/core": patch
---

A memory store's transaction whose commit is refused after its appends, such as by a reseal whose payload has no JSON, now writes none of its events, as SQLite and PostgreSQL roll the whole commit back. Before, its events stayed in their streams while it gave their positions back, so the next append took the same position and overwrote one of them in the log.
