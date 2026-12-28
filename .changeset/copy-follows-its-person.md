---
"@bounda-dev/core": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
---

**Forgetting a person now reaches what a projection copied of them into someone else's row.** Bob's row in a directory holds the name of Ana, who referred him. `app.forget("ana")` destroyed Ana's key, but the copy was sealed under Bob's alone: queries went on answering it, and so did every backup. Now a copy is sealed under the keys of both, so it reads as `null` once either is forgotten, in the live database and in any copy of it. A column kept in the clear is emptied, or its row deleted when the column is not optional. What the law keeps of Ana is kept in the copy too, and ends with its retention.

- **Rebuild the read models whose projections read one person's row and write another's** (`bounda rebuild <read-model>`): rows written before this version do not say whom they were copied from.
- **A value made of several persons'**, such as a list of names, goes whole with the first of them forgotten, until a rebuild makes it of those left.
- Each personal column gets one more beside it, `<column>__from`, added when the app starts. **An app with a read model's field whose name ends in `__from` does not start**: rename the field, then rebuild that read model. On Cloudflare an object whose table still has the old column does not start, so it cannot rebuild it. There:
  1. Give the read model a new name too.
  2. The old table goes by itself an hour after the first forgetting it misses. Until then it keeps the copies of whoever you forgot before this version, so delete it now if you forgot anyone: in the constructor of your object's class, before `super(ctx, env)`, run `ctx.storage.sql.exec("DROP TABLE IF EXISTS bounda_rm_<old_name>")`, and the same for `bounda_rm_<old_name>__rebuild`, which a rebuild left halfway keeps. The name goes in snake case, and your `tablePrefix`, if you set one, takes the place of `bounda_`.
  3. Call `rebuildReadModel("<newName>")` on each object. Until then, or until its next alarm, queries of the new read model find nothing.
- **A projection of yours that writes over a personal column kept in the clear through `client.raw`** sets its `<column>__key` to `NULL` in the same statement. Without it the new value still counts as copied from whoever the old one was, and goes when they are forgotten.

[Copied from another person](https://docs.bounda.dev/personal-data/read-models/#copied-from-another-person) says what the runtime tells as a copy and what it does not.
