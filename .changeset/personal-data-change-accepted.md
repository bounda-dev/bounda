---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
"@bounda-dev/react-router": minor
"@bounda-dev/cli": minor
---

**Editing `bounda.personal-data.ts` destroys nothing until you accept it.** A shorter retention, `runtime.personalData.retention` included, or an erasure exemption dropped applied at once to everyone, and destroyed their data for good in the next passes of the worker. Each database now keeps the declaration it accepted, and while the code declares something else, the retention, a `forget`, and the forgettings the forget ledger applies again after a restore destroy only what both allow. What keeps data for as long or longer is still accepted by the start, as is any change of a category the database holds nothing of.

**Accept what waits with `bounda personal-data changes --apply`**, or `app.acceptPersonalDataChanges()` from code, a Worker's included, once the new declaration runs on every instance. `bounda personal-data changes`, `app.personalDataChanges()` and `bounda status` show it; `--tenant` and `--all-tenants` go through tenants, which `listTenants` lists for code of your own. It is recorded in the access log as `acceptPersonalDataChanges`. The forget ledger keeps every declaration accepted, so a copy restored from before one takes it again without asking, and does not take back one that a later start widened. If you relied on a shorter retention applying as it was deployed, run it after the deploy.

- `forgetTenant` refuses while a category that left `legal-obligation` waits, as it does before the change, unless `despiteLegalObligations` says otherwise.
- The `keptUntil` and `restrictedUntil` of an export say when the runtime forgets the data, under both declarations.
- The storage gains a table, `bounda_accepted_declaration`, which `bounda migrate` and any start create. An adapter of your own gives `Storage` and its transactions an `acceptedDeclaration` store, which `acceptedDeclarationStoreContract` checks.
