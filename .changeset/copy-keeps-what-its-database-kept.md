---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": patch
---

**A restored copy keeps the values its database had moved on alive.** Keep `address` in `offers`, 7 days, and move it to `census`, 6 years, five days after a customer's last order. The database moves the address. A copy from before that order knows nothing of it: started a month later with code that marks the address in `archive`, it took the address as past its 7 days and destroyed it. It did so too for a customer active all along, when the code had moved the field on again since: it judged the value as of the last move, by the category it was in before the first.

A copy now ends a value as past its days only where its database could have. It goes through each move the database made, with the category the value was in then. And once a walk ends, the database tells the forget ledger what it ended with the mark it already raised: `ended`, a digest of those values, and `endedOwn`, both new optional fields of `ForgetLedgerMark`. A move that ended nothing of a field, or whose ended values the entries all name, took every other one on, whatever the copy knows of the person. The database asks the ledger nothing more and writes nothing more to it. A copy reads the entries once more at its start and at its first pass, only when a move it learned from the ledger ended values of that field.

A copy no longer records a second, empty `PersonalDataForgotten` for an entry that only names what an earlier one had left out.

Where nothing tells, as for walks that ended or began before this version, or that a restart cut in two, a copy whose person was active after the backup judges as before. Two cases are left where a copy keeps a value past its days, in [what a move had kept](https://docs.bounda.dev/personal-data/ledger-entries/#what-a-move-had-kept).

The SQL ledgers gain two columns as they migrate. A ledger of your own that drops the new fields of a mark works as before, without this: return them as raised, and neither once the same value is raised again at the same time with others, which `forgetLedgerContract` now tests. An earlier version ignores them in a ledger of your own, and does not start on a SQL ledger this one has migrated.
