---
"@bounda-dev/core": patch
---

**On SQLite, libSQL and a Durable Object, data in several categories no longer breaks what is written over.** When a person had personal data in two categories or more, writing again a row that names them failed with `UNIQUE constraint failed: bounda_person_rows…`. PostgreSQL was never affected. It showed in two places:

- **A command sent again with an [`idempotencyKey`](https://docs.bounda.dev/guides/idempotent-commands/) that had expired was refused.** It failed with that error and stored none of its events, until a worker purged the key; an app without a worker never did. The command now runs, as with any expired key.
- **Snapshots stopped.** The second [snapshot](https://docs.bounda.dev/concepts/long-streams/#snapshots) of such a person's aggregate failed, and from then on that aggregate got no new snapshot for anyone. Commands went on with the right state, reading more events each time.

There is nothing to do beyond upgrading: the migration that fixes an existing database runs when the app starts, or with `bounda migrate`, and changes no data. A snapshot subscriber that was failing goes on by itself at its first pass, writes the snapshots that were missing, and its failure is marked resolved.
