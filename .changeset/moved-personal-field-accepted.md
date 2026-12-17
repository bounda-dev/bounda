---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
---

**Moving a field to a category that keeps less destroys nothing until you accept it.** A field moved from `invoices`, kept 6 years by law, to `contact`, kept 30 days, was sealed anew under `contact` by the backfill and followed its retention and forgettings at once; a person forgotten before the move, whose `invoices` the law kept, lost the value as it was sealed. The database now keeps the category it accepted each field in, and until you accept the move its values stay sealed in the category they come from, kept as long as either category keeps them, in the retention, `forget`, `forgetTenant` and the forgettings the forget ledger applies again after a restore; once you accept it, the worker moves them and they follow the new category, so a person forgotten there loses them. A move to a category that keeps as much needs nothing.

- `app.personalDataChanges()`, `app.previewPersonalDataChanges()`, `bounda personal-data changes` and `bounda status` list the move under the category it goes to, and `app.acceptPersonalDataChanges()` accepts it. `PersonalDataChange` gains `moved`: `{ from, fields }` for a move, `null` for a change of the category itself.
- A field an event, a command or a process state gains in the same deploy as it loses one the database accepted, as an upcast renames it, waits as that one would.
- The forget ledger keeps where each field was accepted with the rest of the declaration, so a copy restored from before an acceptance takes it again.
