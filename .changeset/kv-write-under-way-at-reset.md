---
"@bounda-dev/core": minor
"@bounda-dev/cloudflare": minor
---

A Workers KV forget-ledger write still under way when its Durable Object is reset can no longer leave a forgotten tenant's entries in KV: the KV ledger's clear of a forgotten tenant leaves a key saying so, and `sweepForgottenKvForgetLedger`, which `createWorker`'s `scheduled` runs on every KV forget ledger the configuration names, removes whatever such a put lands there after the clear, recording each tenant it leaves with nothing again as `clearForgetLedger`. Give the Worker of an app on a KV ledger a cron trigger for it. `forgetLedgerClearLogOf` records such clears out of any app.

Documents what such a write may otherwise cost: the object holds its writes under way in memory, so after a reset (a restore of its storage, an eviction or a deploy) one that lands below where the next object has read is never read. A strict app loses nothing by it; one that is not strict loses to a restore what KV did not take within the ledger's `timeout`, as it loses a write KV never takes.
