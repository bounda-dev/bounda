---
"@bounda-dev/core": patch
---

A forget ledger whose mark cannot be read is said in the log once until the mark is read again, and a declaration of a restore that read it now counts as that reading: a ledger that fails after it is logged again, where before it stayed silent until a check or a start had read the mark. Nothing else changes in what the restore watch counts or tells the ledger; where it moves one of its checkpoint rows only up and the row is already that far, it now writes the value the row holds, where it skipped the write.
