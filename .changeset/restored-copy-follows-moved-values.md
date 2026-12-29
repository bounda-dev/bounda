---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cli": minor
---

**A restored backup no longer brings back data that had changed place before it was forgotten.** You mark `address` as personal, or move it from one category to another, and later someone asks to be forgotten: the database destroys their address. If you then restored a backup from before the change, the address was still there in the clear, or under the key of its earlier category, and the forget ledger named neither. The copy kept it and gave it in `exportPersonalData`. Now it destroys it as it starts, or keeps it when the law made the database keep it.

The same goes for someone forgotten before you marked anything as personal, when you mark it after that and restore a backup from before.

- Each personal key remembers where the values it seals were before: the fingerprints of their earlier keys, and whether they were in the clear. The ledger's entry of a forgetting copies that in a new field, `origins`, which holds names of your code and fingerprints, never a value. `bounda migrate` adds a column to each.
- **A ledger of your own has to keep `origins`**, as [the entries of the ledger](https://docs.bounda.dev/personal-data/ledger-entries/) says, and `keyOriginsOf` reads it back.
- **An adapter of your own has a new method to write**, `noteOrigins` on its `PersonalKeyStore`. `personalKeyStoreContract` tests it.

What was forgotten before this version has no `origins`: a copy restored from before such a change judges it as it did.
