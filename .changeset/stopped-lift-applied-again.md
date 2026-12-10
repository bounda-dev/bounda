---
"@bounda-dev/core": minor
---

`app.applyAgain` and `bounda forget-ledger apply` no longer answer `reconciled` for a lift, or its announcement, whose earlier application by hand stopped after its record and before its commit: the record sat where the reconciliation reads, but the reconciliation commits no lift the ledger did not read committed, so the person stayed restricted. They apply it now, and `listStrandedForgetLedgerEntries` and `bounda forget-ledger stranded` list it again.
