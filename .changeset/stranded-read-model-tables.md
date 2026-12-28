---
"@bounda-dev/core": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
---

**The table of a read model you renamed or deleted no longer keeps the data of someone forgotten.** The old table stays in the database when its read model goes, and no forgetting reached it: a column marked `.personal({ clear: true })` went on holding the name of whoever was forgotten later. Now the table is dropped an hour after the first forgetting or correction it misses. While an instance of the code that declares it still runs, it stays, and it goes within two hours of the last one stopping. Tables left by renames from before this version go the same way. `forgetTenant` drops them at once.

- **SQL of yours that reads the table of a read model that is gone stops finding it.** Point it at the new name. Your app loses nothing: if the read model comes back, it fills again from the events.
- **An adapter of your own needs one more method, `dropReadModel`**, which `readModelRebuildContract` covers. One built with `createSqliteAdapter` has it already.

[A read model renamed or deleted](https://docs.bounda.dev/personal-data/read-models/#a-read-model-renamed-or-deleted) says when it goes. [Limitations](https://docs.bounda.dev/reference/limitations/#a-read-model-in-a-database-no-longer-configured) lists the tables it leaves for you to drop.
