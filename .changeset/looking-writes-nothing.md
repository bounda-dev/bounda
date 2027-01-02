---
"@bounda-dev/core": minor
"@bounda-dev/cli": minor
"@bounda-dev/sqlite": minor
"@bounda-dev/postgresql": minor
"@bounda-dev/cloudflare": minor
---

**A command that only looks no longer writes in the app's database.** `bounda status`, `dead-letters list`, `reproduce`, `recipients`, `personal-data export`, `personal-data changes` without `--apply`, `samples capture`, `export-tenant` and `forgotten` started the app to look at it, and a start writes. Run on production from code not deployed yet, one that took a newer version of Bounda, renamed an event or changed a read model's fields, they left the deployed app refusing to start. Now they open every store only to be read, and the deployed app starts as if they had not run.

They no longer create or migrate anything either: on a database with no tables of Bounda, or with older ones than the version you run, they say so and stop. On a copy just restored, those that hand out personal data wait until the app starts on it.

**`bootReader()` and `createAppReader()` do the same from your code**: [an app opened only to be read](https://docs.bounda.dev/guides/opening-to-read/), for a script, a dashboard or a check of new code against real data.

**If you wrote an adapter of your own**, add `readOnly()`, which gives the same database and writes nothing. `appReaderContract` proves it. SQLite adapters built with `createSqliteAdapter` have it already.
