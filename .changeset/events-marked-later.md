---
"@bounda-dev/core": minor
"@bounda-dev/postgresql": patch
"@bounda-dev/sqlite": patch
"@bounda-dev/cloudflare": patch
---

**Marking an event's field `personal()` in a later deploy no longer leaves the copies a read model made of it in other people's rows.** When a projection had copied one person's name into another person's row while the event's field was not marked, forgetting them left the copy there until you ran `bounda rebuild`. Now the app rebuilds that read model by itself, once the events written before the mark are sealed.

- **It goes on serving meanwhile.** Only if someone is forgotten before the rebuild is done are its queries and exports refused, with `READ_MODEL_RESTORING`, until it is.
- **In a rolling deploy**, what the previous code writes gets the same once that code has stopped.
- **Nothing is rebuilt** when the events named their person already and only gave their values to that person's rows.
- **Upgrade first, mark later**: an earlier version of Bounda leaves no word of what it sealed, projected or forgot. Mark the field in a deploy after the one that upgrades, or stop the previous code before it.
- **If you already marked an event's field later** with an earlier version, nothing is rebuilt for you: that database does not tell. Run `bounda rebuild <read-model>` once for each read model that copies from it.
