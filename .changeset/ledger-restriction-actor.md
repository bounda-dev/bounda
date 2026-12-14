---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cli": minor
---

The forget ledger keeps who asked for each change of restrictions, in a new `actor` field of its entries (an eighteenth version of the ledger's SQL table, with an `actor` column). A restriction that a lift or the reconciliation commits after its call died, and a change of restrictions committed again after a restore or applied again by hand, now name that actor in `metadata.actor` instead of nobody, or the `--actor` of `bounda forget-ledger apply`. A ledger of your own keeps the field as appended; an older Bounda reading it leaves the entry for this version.
