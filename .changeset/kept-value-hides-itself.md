---
"@bounda-dev/core": minor
---

**What a forgetting kept no longer hides the data in force beside it.** A row that held both a value an erasure exemption kept past `forget(person)` and one in force, the new email of a person who came back, or a phone in a category not forgotten, was left out whole of a query on no basis. Such a query now reads the row, with each kept value as `null`, and a filter sees what it reads: `where: { email }` finds no row by a kept email, and `where: { email: null }` finds it. A row with nothing in force beside the kept value stays left out, and so does one whose kept value is in a `.personal({ clear: true })` column. Nothing changes on the `erasure-exemption` basis, on those of article 18(2), nor for a person who asked for a restriction.

What to look at in an app:

- **A projection that writes new data on a person's old rows brings them back** to lists, counts and totals, with their columns that are not personal. Do not write to those rows, or mark those columns `.personal()` in the category that is kept: [What a forgetting kept](https://docs.bounda.dev/personal-data/read-models/#what-a-forgetting-kept).
- **SQL you write leaves those rows out, as before, until it says what it matches by.** `client.unrestricted(alias, { matching: ["email"] })` names every sealed field the statement mentions, its `__index` and `__key` columns included, but to select the field itself under its own name or through `*`, which counts as a mention through `client.raw` alone; `[]` is for a statement that mentions none otherwise. It then reads the rows `table` does, except those whose kept value is in a field named. Without `matching`, a count in SQL is lower than that of `table`. A field mentioned and not named, as in `SELECT c.email__index AS ix`, may tell of its kept value: [Restricted rows](https://docs.bounda.dev/reference/limitations/#restricted-rows).
- **An adapter of your own** takes `matching` as the third argument of `RestrictedReads.condition`, and leaves a row out by `isReadOnNoBasis`; `keptValuesContract` proves it. An adapter built on `createSqlRestrictedReads` has nothing to do.

A row with a kept value in a `clear` column is now left out from the moment of the forgetting, not once the read model has projected it.

A value written in a category already forgotten is now marked as no one's when it is written. Rows written before count once too many beside a kept value, though no query reads the value, until the read model is rebuilt.

`SealedField` and `UnrestrictedOptions` are new types.
