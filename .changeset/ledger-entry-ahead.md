---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

A forget ledger's entry that holds a field this version of Bounda does not know, as a kind of entry a later version adds, or a change of restrictions of a type it does not know, waits for the newer code that wrote it and is never applied as another kind. Before, an entry without a `restriction`, `redaction` or `disclosure` was taken for the forgetting of the person as a whole, and a change of restrictions of an unknown type was committed as an announcement. The reconciliation leaves such an entry for that code, applies the rest and counts it in `waiting`; `freezeTenant` rejects with the new `ForgetLedgerEntryAheadError` (`SCHEMA_AHEAD`) while it waits, and `applyAgain` and `forgetAgain` reject with it before applying any entry. `bounda forget-ledger apply --from` and `bounda forget --from` refuse such a line, naming the line and the field, where they used to leave the field out. A ledger of your own hands out each entry with the fields it was appended with and no other. `ledgerEntryAheadOf`, from `@bounda-dev/core/adapter`, tells what of an entry only a newer version knows.
