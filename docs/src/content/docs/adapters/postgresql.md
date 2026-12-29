---
title: PostgreSQL
description: PostgreSQL through Postgres.js, for apps that run more than one instance.
---

`@bounda-dev/postgresql` stores everything in PostgreSQL through
[Postgres.js](https://github.com/porsager/postgres).

```ts
import { postgresql } from "@bounda-dev/postgresql";

postgresql({ url: process.env.DATABASE_URL! });
postgresql({ host: "localhost", port: 5432, database: "shop", user: "shop", password: "…" });
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `url` | | A `postgres://` connection URL |
| `host`, `port`, `database`, `user`, `password`, `ssl` | | The same, as parts |
| `schema` | `public` | The schema that holds every Bounda table; created if missing |
| `tablePrefix` | `bounda_` | Put in front of every table Bounda creates |
| `maxConnections` | `10` | Size of the connection pool |
| `location` | | Where the server keeps its data, a country in lower case such as `"de"` or an area such as `"eu"`. See [data location](/personal-data/transfers/) |
| `safeguard` | | What allows keeping the data in `location`, under another legal regime than `storage`'s, such as `"standard-contractual-clauses"`, or `"data-privacy-framework"` in the United States once you verified the provider is on its list, for a read model or store kept apart. None in the European Economic Area or in a country an adequacy decision covers whole. See [stores in another jurisdiction](/personal-data/transfers/#in-another-jurisdiction) |

## How it stores things

- `position` in the events table is a `BIGSERIAL`. Every append takes a transaction-scoped advisory
  lock (`pg_advisory_xact_lock`) before writing, so positions are handed out in commit order and a
  reader of the global stream never sees a gap that a later commit would fill. The lock bounds write
  throughput to what one connection can commit
  ([the ceiling, and one store per tenant with `schema`](/concepts/how-it-runs/#the-ceiling-with-numbers)).
  The lock, like the notification channel and the read models' locks below, belongs to the
  store's `schema`, so stores in two schemas of one database never wait on each other.
- The stream version is checked in the same transaction as the write; a stale version rolls back
  with a `ConcurrencyError` and the command is retried with fresh state. So are the people the
  events name: the rows of their keys and of `bounda_persons` are read under a share lock, after
  the advisory lock that `forget` and `restrict` also take first, so a person forgotten or
  restricted beside the append is so before it or after it, never across.
- The transaction ends with `pg_notify` on a channel named after the schema and the events
  table (`public.bounda_events` by default), carrying the last position written. PostgreSQL
  delivers it at commit. Every worker listens on that channel through a dedicated connection Postgres.js keeps
  open and re-establishes on its own, and runs a dispatcher pass as soon as it hears; between
  notifications it polls only every `runtime.dispatcher.idleInterval`. See
  [Tuning](/guides/deployment/#tuning).
- Handler claims are single `INSERT … ON CONFLICT DO UPDATE … RETURNING` statements; due
  scheduled commands are taken with `FOR UPDATE SKIP LOCKED`. Any number of instances can run the
  worker role and each due command is claimed by one of them at a time.
- Payloads and metadata are `jsonb`; read-model booleans, dates and JSON fields use `boolean`,
  `timestamp with time zone` and `jsonb`. Numbers are `double precision`. Strings are
  `text COLLATE "C"`, which compares them by code point as SQLite does, so a range, an `orderBy`
  and hand-written SQL over the column find the rows in the same order on both. The collation also
  folds case in ASCII only, again as SQLite does: in hand-written SQL, `lower()`, `upper()` and
  `ILIKE` leave `Á` as it is, unless the expression names another collation
  (`lower("name" COLLATE "und-x-icu")`, on a server built with ICU).

Storage and read models opened from the same `postgresql(...)` share one pool, closed when the
app stops.

The schema travels with each connection, and some hosted servers and connection poolers ignore it
there. So before it uses a pool, Bounda asks the server which schema it is in. When it is not
`schema`, it asks for it again in the connection's `options`, which Neon takes, and when that does
not do it either the start fails with a `ConfigurationError`: one tenant's data never lands in
another's tables. Name the schema only here, not in a `search_path` of the `url`, nor in one of its
`options` or the role's: one that disagrees with `schema`, `public` included, is refused.

An adapter pointed at another database also serves as a [tenant key
store](/personal-data/keys/#the-tenant-key-store), `tenantKeys: postgresql({ url:
process.env.TENANT_KEYS_URL })`, one table for every tenant, written under compare-and-set, or as
a [forget ledger](/personal-data/forget-ledger/). As a forget ledger, its `url` must
reach the primary for reads as for writes, never a standby or a proxy that sends reads to one: a
ledger shows every write it took to the next read, and a replica behind the primary would hide an
entry the reconciliation then reads past. One pointed at the storage's own database and schema is
refused. Another schema of the same database is not enough for the tenant's
key: a dump or a point-in-time restore of the database carries every schema.

## In tests

The adapter's own tests start `postgres:17` with [Testcontainers](https://node.testcontainers.org/),
and the same works for an app: see
[against a real database](/guides/testing/#against-a-real-database).
