---
"@bounda-dev/core": minor
"@bounda-dev/cloudflare": minor
---

Document what a Workers KV forget-ledger write still under way when its Durable Object is reset may cost: the object holds such writes in memory, so after a reset (a restore of its storage, an eviction or a deploy) one that lands below where the next object has read is never read. A strict app loses nothing by it; one that is not strict loses to a restore what KV did not take within the ledger's `timeout`, as it loses a write KV never takes.
