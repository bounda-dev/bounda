---
"@bounda-dev/core": patch
---

A change of a person's restrictions that another one overtook is no longer committed later by the reconciliation. `restrict` and `unrestrict` write their intention to the forget ledger before they commit, planned on the restrictions the person has; when another change commits in between, the transaction plans it again and the first intention stays in the ledger. The reconciliation took that intention for one whose commit never happened whenever the change that overtook it was dated before it, as one is whose clock was read first, and committed it once it was a minute old, with the restrictions it had recorded: a second `ProcessingRestricted` with a later `since`, a restriction of the person as a whole narrowed to a category, a restriction that had been lifted brought back, or the lift of one no longer held announced and scheduled. Whoever asked for that change had been answered that nothing changed.

An intention whose commit the ledger never saw is now committed only while the person's restrictions still plan it, which is what its own transaction checks. That also commits the one such intention the reconciliation used to skip: a `restrict` that adds nothing and calls off an announced lift. An entry the ledger saw committed is applied again after a restore as before.
