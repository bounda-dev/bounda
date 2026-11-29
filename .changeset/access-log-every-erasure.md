---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
"create-bounda": minor
---

Record in the access log every erasure the runtime and an operator make: each prune of the forget ledger past `keepFor` (`pruneForgetLedger`: `pruneTenantForgetLedger` and `bounda forget-ledger prune`, now with `--actor`, the app's periodic reconciliation and the Cloudflare keeper's alarm), each pass of the retention of dead letters (`purgeDeadLetters`) and of subscriber failures (`purgeSubscriberFailures`) that removed any, `retireTenantKeys`, and the keys a reseal destroys (`reseal`). A tenant's forgetting is recorded once whatever process dies: the tenant key store keeps its record until the access log took it, and when the call that asked for it dies before recording it, the first instance that settles the forgetting once the call's claim ran out records it as that call's actor, `takenOver: true`. `ForgetLedger.prune` resolves to how many entries it removed; `pruneTenantForgetLedger` takes `logger`, `errorText` and `actor`, and resolves `entries`; `createBoundaKeeper` takes the app's `registry`; `forgetLedgerPruneLogOf` records the prunes of a store that prunes itself.
