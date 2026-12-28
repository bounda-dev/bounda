---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cli": minor
---

**A restored backup no longer brings back what was destroyed before you made its category last longer.** Someone asks to be forgotten and the database destroys their address, or its 30 days pass. If a later deploy kept that category for longer, or declared that the law keeps it through a forgetting, and you restored a backup from before, the copy judged the past by the new rule: it kept the address and gave it in `exportPersonalData`. The same happened after you raised or removed the app's own `retention`. Now the copy ends as the database did, and what a forgetting kept by law stays kept.

- The forget ledger's entry of a forgetting says what it did in a new field, `outcome`: the names of the categories it forgot, and of those it left something kept of. `bounda migrate` adds its column. **A ledger of your own has to take the field from the entry that turns an intention committed, and keep it**, as [the entries of the ledger](https://docs.bounda.dev/personal-data/ledger-entries/) says.
- The database and the ledger also keep the rules each category had before, and since when. An adapter that stores the accepted declaration whole needs no change: `AcceptedCategory` has a new optional `before`.

What was forgotten before this version has no `outcome`: a copy judges it as before, and in doubt keeps the data.
