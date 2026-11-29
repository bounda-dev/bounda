---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

Reach the forget ledgers a tenant's entries were kept in before, and clear a forgotten tenant's entries from every ledger store that holds them.

- `runtime.personalData.formerForgetLedgers` names the forget ledgers a tenant's entries were kept in before `forgetLedger.store`, as a move to another store leaves them. Nothing else names them: the app never opens one when it starts, every walk across the stores reads each after the ledger in force, so `bounda forget-ledger prune --all-tenants` prunes it, `bounda forget-ledger stranded` reads it for the entries no app applies and `listForgetLedgerTenants` names, of each store, the tenants that name it among them in the new `former`; the record of processing lists each, as `former-forget-ledgers`, with its location, and reports one that declares none.
- Forgetting a tenant reaches every ledger store besides the one its configuration names that may hold its entries: its former ledgers, and, in an app given the project, every store the project's configurations name, as `removeKeyCopies` reaches tenant key stores. The disclosures each holds that the database lost are recorded again before the recipients to tell are read, a store that cannot be read presuming every declared recipient, and once every recipient is told the tenant's entries and marks there are cleared behind its fence, before the storage is emptied, tried again 30 seconds after a failure.
- Each clear of a forgotten tenant's entries from a ledger store, the ledger in force included, is recorded in the access log as the new `clearForgetLedger` operation (`ForgetLedgerClearAccess`), `{ namedBy, former }`, `ok` or `failed`. `status().forgottenTenant.forgetLedgerCleared` covers the stores left behind, and is `null` only for a configuration that names no ledger, in force or former.
