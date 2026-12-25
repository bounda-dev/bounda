---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": patch
---

**The privacy laws an app is under judge where it keeps each store, whatever reads its configuration.** Whether keeping a store somewhere is a transfer, and what it rests on, was the GDPR's to say. It is now each law's the app names in `bounda.personal-data.ts`: the app's start, the record of processing, a rebuild, every command and every function that takes a configuration judge it under them, and under the GDPR alone when they are told none, as an app without that file is. Under the GDPR alone each refuses what it did, in the same words, and writes nothing to a store it refuses.

- **Breaking:** `checkPlacement`, in `@bounda-dev/core/adapter`, takes `laws`, required: the names of the laws the app is under, `["gdpr"]` for an app without a `bounda.personal-data.ts`. Add `laws: ["gdpr"]` to keep what it refused. An empty list is refused.
- **Breaking:** an adapter definition's `check` is handed those names as its second argument, `check(config, laws)`: one that calls `checkPlacement` passes them on.
- `migrateTables`, `withEncryptedFiles`, `rewrapTenantKeys`, `listTenantsUnderPreviousMaster`, `listTenantsWithKeyCopies`, `listForgetLedgerTenants`, `inspectTenantKeys`, `listTenants` and `removeStaleTenantKeys` take `laws`, optional, the same names. `withEncryptedFiles` also takes the project's `registry`, as `removeStaleTenantKeys` did, and both read the laws there when they are given it. Without either they judge under the GDPR alone.
- `loadPrivacyLaws`, in `@bounda-dev/core/node`, resolves the laws a project is under from its `bounda.personal-data.ts` alone, `["gdpr"]` without that file, and rejects for a `laws` the app's start refuses.
- `privacyLawsOf`, in `@bounda-dev/core`, gives those names from a registry, from `laws`, or the GDPR alone without either, and throws for a declaration that exports no `laws` and for a list that names none, a law Bounda does not admit, or one twice: what hands `laws` on reads them through it, so a refused `laws` stops it whatever the configuration holds.
- `bounda migrate`, `bounda rekey`, `bounda tenant-key rewrap-master` and `bounda tenant-key status` still run while a module of the app does not import: they read `bounda.personal-data.ts` alone, and stop when its `laws` is refused or the file does not import.
- A `bounda.personal-data.ts` whose `laws` is refused now stops `bounda forgotten`, `bounda restore`, `bounda forget-ledger prune` and `bounda tenant-key remove-stale` too, which read the laws from the registry, and `bounda forget-ledger prune --all-tenants` and `bounda personal-data changes --all-tenants`, which hand them on. At the start it is told before a configuration that is refused.
- On Cloudflare, `boundaNamespace`, `tenantStub` and `createWorker` take `laws`, optional. `createWorker` reads them from its `registry` when it is given one, as `createBoundaKeeper` and the object do, and so does `createBounda` from `@bounda-dev/react-router/cloudflare`. Without either they judge under the GDPR alone. Each refuses a registry whose declaration exports no `laws`, and `laws` it is given that Bounda refuses, with nothing in the configuration for them to judge too.
- Where an app is under several laws, a refusal names the law it is under: `readModels.search, under gdpr, keeps its data in "us" without a safeguard`.
