---
"@bounda-dev/core": patch
---

**A PostgreSQL backup restored with `pg_restore --clean` no longer leaves rows it does not hold in a read model added since.** `pg_restore` drops only the tables the backup holds. A read model you added after taking it kept its table, and queries went on answering with customers the restored database knows nothing of. Now its rows go and it is projected again from the restored events, when the app starts and under a running app.

It does not reach the table of a read model your code no longer declares. [Restoring PostgreSQL](https://docs.bounda.dev/guides/backups/#postgresql) says how to leave none.
