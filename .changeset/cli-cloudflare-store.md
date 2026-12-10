---
"@bounda-dev/cli": patch
---

Every command that opens the store, `bounda status`, `rebuild`, `dead-letters`, `forget`, `restrict` and the rest, now loads a Cloudflare project and says that a Durable Object's store is opened only by its object, to be reached from a Worker through `connect(tenantStub({ config, env, tenant }))`, where it failed to load the configuration with Node's error on `cloudflare:workers`. `forget --from`, `forget-ledger apply` and `restored`, which no call from a Worker does, say that instead.
