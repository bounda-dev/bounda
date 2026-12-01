---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/postgresql": minor
---

A forget ledger entry holds a disclosure only with its whole `transfer`, and the store holds it only under that whole transfer too: two transfers to one recipient that differ in the regime or the partial adequacy decision alone, first recorded in the same millisecond, no longer read as one, so a lost second one is recorded again. `ledgerDisclosureOf` no longer derives the transfer of an entry written before ledgers kept one from its country and safeguard: it returns `null` for it, and the ledger fails the read, as for any disclosure it cannot read; `bounda forget-ledger apply` refuses such a line likewise. The forget ledger's thirteenth migration is kept for the numbering and no longer rewrites anything; `migrateForgetLedgerTransfers` is removed from `@bounda-dev/core/adapter/sql`.
