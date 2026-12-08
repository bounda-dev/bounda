---
"@bounda-dev/cloudflare": minor
---

A tenant's keeper wakes the tenant's Durable Object once the oldest entry of its forget ledger is as old as `forgetLedgerCarryAge` gives for the app's `keepFor` and `reconcileEvery`, which `durableObjectForgetLedger` now tells the keeper together, and again while one is, each half of what `keepFor` leaves past that age, through the binding `cloudflare()` names, so an object asleep that long still copies an entry its reconciliation leaves to apply later before the keeper's alarm removes it. The next wake is reckoned under the `keepFor` the keeper is told last, so lowering it never lets the alarm remove an entry before the object is woken for it. A wake that fails, or a Worker without that binding, is logged through the keeper's `logger` and tried again within the hour.
