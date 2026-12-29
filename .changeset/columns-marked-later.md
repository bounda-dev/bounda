---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": patch
"@bounda-dev/sqlite": patch
"@bounda-dev/cloudflare": patch
---

**Marking a read model's column `.personal()` in a later deploy no longer leaves what it held of someone you then forget.** When a projection had copied one person's name into another person's row while the column was `.notPersonal()`, forgetting them left the copy there until you ran `bounda rebuild`. Now the app rebuilds that read model by itself, and refuses its queries and exports with `READ_MODEL_RESTORING` until it is done. The rest of the app serves.

- **How long it takes**: as long as projecting its events. A small read model is back within a read or two. When the same deploy marks a field of an event, the rebuild waits until the events written before are sealed.
- **In a rolling deploy**, the read model is rebuilt again for what the previous code projects into it meanwhile. When the deploy marks a field of an event, so is any read model with personal columns that projects an event the previous code still writes in the clear: a copy of it in someone else's row did not go with its person either.
- **Upgrade first, mark later**: an earlier version of Bounda does not say what it projects without the mark. Mark the column in a deploy after the one that upgrades, or stop the previous code before it.
- **Nothing is rebuilt** when the column is new or held no value, or when the read model projects no event of your app.
- **A copy from before the mark**, restored under the app or before a start, gets the same.
- **If you already marked a column later** with an earlier version, nothing is rebuilt for you: that database no longer tells. Run `bounda rebuild <read-model>` for it once.
