---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
---

**The privacy laws an app is under judge where it keeps each store, wherever its declaration is loaded; what reads the configuration alone refuses only what no law is needed for.** Whether keeping a store somewhere is a transfer, and what it rests on, was the GDPR's to say whatever read the configuration. It is now each law's the app names in `bounda.personal-data.ts`, so it is judged where the registry is: the app's start, the record of processing, a rebuild and every command that loads the project. Under the GDPR alone those refuse what they did, in the same words.

- **Breaking:** `checkPlacement`, in `@bounda-dev/core/adapter`, takes `laws`, required: the names of the laws the app is under, `["gdpr"]` for an app without a `bounda.personal-data.ts`. Add `laws: ["gdpr"]` to keep what it refused. With `[]` it refuses only what no law is needed for.
- **Breaking:** an adapter definition's `check` is handed those names as its second argument, `check(config, laws)`: one that calls `checkPlacement` passes them on.
- `bounda migrate`, `bounda rekey`, `bounda tenant-key rewrap-master` and `bounda tenant-key status` read the configuration alone, so that they run while a module of the app does not import. They, and `migrateTables`, `withEncryptedFiles`, `rewrapTenantKeys`, `listTenantsUnderPreviousMaster`, `listTenantsWithKeyCopies`, `listForgetLedgerTenants`, `inspectTenantKeys` and `listTenants`, no longer refuse a store kept under another regime without the safeguard it takes, a safeguard where none is taken, or a derogation. They still refuse a location Bounda does not know, a store without a `location` under a `storage` that declares one, and a `safeguard` on `storage`, without a `location` or under a `storage` without one. The app's start refuses the rest, as it did.
- `withEncryptedFiles` takes the project's `registry`, optional: with it the app's laws judge as at the start. `bounda restore` and `bounda forgotten` hand theirs, and refuse as before. `removeStaleTenantKeys` judges the configurations it reaches when it is given a `registry`.
- On Cloudflare, what takes the configuration alone, `boundaNamespace` and a `createWorker` without a `registry`, refuses only what no law is needed for, and the object refuses the rest when it starts, in the same words. `createBoundaKeeper`, and a `createWorker` given the `registry`, refuse as before.
- At the start, a `bounda.personal-data.ts` whose `laws` is refused is told before a configuration that is.
