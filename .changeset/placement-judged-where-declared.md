---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": patch
---

**Whoever writes an adapter, or calls Bounda's functions on a configuration, says which privacy laws judge where its data is kept.** Those laws, and no longer the GDPR alone, say whether keeping a store somewhere is a transfer and what it rests on. An app that only declares its stores changes nothing.

- **Breaking:** `checkPlacement`, in `@bounda-dev/core/adapter`, takes `laws`, required: the names of the laws the app is under. Add `laws: ["gdpr"]` to keep what it refused. An empty list is refused.
- **Breaking:** an adapter definition's `check` is handed those names as its second argument, `check(config, laws)`: one that calls `checkPlacement` passes them on.
- `AppDataLocationOptions`, in `@bounda-dev/core/adapter`, is `DataLocationOptions` for the laws of the project. An adapter of your own takes it to serve an app under several laws; under the GDPR alone, one typed with `DataLocationOptions` compiles as before.
- `migrateTables`, `withEncryptedFiles`, `rewrapTenantKeys`, `listTenantsUnderPreviousMaster`, `listTenantsWithKeyCopies`, `listForgetLedgerTenants`, `inspectTenantKeys`, `listTenants` and `removeStaleTenantKeys` take `laws`, optional, and judge under the GDPR alone without it. `withEncryptedFiles` also takes the project's `registry`, as `removeStaleTenantKeys` did, and both read the laws there.
- `privacyLawsOf`, in `@bounda-dev/core`, gives those names from a registry; `loadPrivacyLaws`, in `@bounda-dev/core/node`, from the project's `bounda.personal-data.ts`.
- On Cloudflare, `boundaNamespace`, `tenantStub` and `createWorker` take `laws`, optional. `createWorker`, and `createBounda` from `@bounda-dev/react-router/cloudflare`, read them from their `registry` when they are given one.
- A `bounda.personal-data.ts` without a valid `laws` stops every command that reads it: `bounda migrate`, `bounda rekey`, `bounda restore`, `bounda forgotten`, and those of `bounda tenant-key` and `bounda forget-ledger`.
