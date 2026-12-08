---
"@bounda-dev/cloudflare": minor
---

A tenant's keeper wakes the tenant's Durable Object once the oldest entry of its forget ledger is half of `keepFor` old, and again each quarter of `keepFor` after while one is, through the binding `cloudflare()` names, so an object asleep that long still copies an entry its reconciliation leaves to apply later before the keeper's alarm removes it. A wake that fails, or a Worker without that binding, is logged through the keeper's `logger` and tried again within the hour.
