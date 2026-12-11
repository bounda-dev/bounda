---
"@bounda-dev/cli": patch
---

`bounda forget-ledger apply --from` keeps the `committed` of a line's `appliedAgain`, as `bounda forget-ledger stranded` prints it for a copy of an entry the ledger read committed, so a lift such a copy stands for is applied again; it dropped it, and refused the lift as applying nothing. A line whose `appliedAgain.committed` is anything but `true` is refused, naming the line.
