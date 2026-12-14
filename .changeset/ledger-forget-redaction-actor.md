---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

The forget ledger now keeps who asked for each forgetting and redaction too, in the `actor` field its entries already carry for changes of restrictions: in the intention written before the commit, and in the copy the stream makes of it. A forgetting or redaction that the reconciliation commits after its call died, or again after a restore, and one applied again by hand, now names that actor in `metadata.actor` instead of nobody, or the `--actor` of `bounda forget-ledger apply`. `bounda forgotten` prints each forgetting's `actor`, and `bounda forget --from` names it over its own `--actor`. A forgetting the retention made still names nobody.
