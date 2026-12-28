---
"@bounda-dev/core": patch
---

**A PostgreSQL backup restored with `pg_restore --clean` no longer leaves rows it does not hold in a read model added since.** `pg_restore` drops only the tables the backup holds. A read model you added after taking it kept its table, and queries went on answering with customers the restored database knows nothing of. Now its rows go and it is projected again from the restored events, when the app starts and under a running app.

On SQLite, `bounda restore` under a running app drops that table instead, and queries of the read model failed until you restarted the app. Now it opens the table again when it finds the restore.

The rows of a read model without projections, which your own code writes, stay as they are. So does the table of a read model your code no longer declares: [Restoring PostgreSQL](https://docs.bounda.dev/guides/backups/#postgresql) says how to leave none.
