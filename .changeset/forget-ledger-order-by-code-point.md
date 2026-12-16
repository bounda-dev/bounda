---
"@bounda-dev/core": patch
---

The forget ledger now orders event ids and tenants by code point on every store, as SQLite does and as the other stores now do. `read`, `readLanded`, `tenants`, `byForgetLedgerOrder` and `byLanding` promised UTF-16 code unit order, which differs for characters outside the Basic Multilingual Plane: the memory ledger kept it, while the SQL ledgers read entries by code point but listed tenants by code unit. On SQLite and PostgreSQL, tidying the rows of refused redactions no longer removes the row of an intention that another event id of its time precedes by code point but follows by code unit.
