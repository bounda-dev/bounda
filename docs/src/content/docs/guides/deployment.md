---
title: Deployment
description: One process and one database, then roles, several instances, tuning and observability.
---

On Node, a Bounda app is a process with a database. There is no broker, no scheduler and no separate
projector to deploy: the runtime does that work inside the process, and which part of it a process
does is a matter of configuration.

## Booting

`boot()` loads `.env`, the configuration and the generated registry, and returns the app. It does
**not** start background work:

```ts
import { boot } from "@bounda-dev/core/node";

const app = await boot();
app.start();
```

`start()` starts the dispatcher — projections, policies and processes — and the worker that runs
due scheduled commands. `boot()` installs `SIGINT` and `SIGTERM` handlers by default, so a
container stop drains passes in flight and closes connections; pass `signals: false` to handle
that yourself, as a script would.

A secret such as an API key reaches the implementation that needs it through its `create`, whose
`env` is `process.env` with `.env` already loaded ([Ports](/guides/ports/)).

## On Bun

An app runs on [Bun](https://bun.sh) as it does on Node, and Node need not be installed: a project
from `bun create bounda@latest` installs, generates, passes its tests and starts there, on SQLite or
PostgreSQL, with or without React Router. Bounda's tests run on Bun 1.5 with every change. An earlier
version may work, but none is tested.

- **A Cloudflare project needs Node to develop.** `wrangler types`, which its `generate` script runs,
  fails on Bun.
- **`bun build --compile` and `--bytecode` are not tested**, and neither is `bun test`: the projects
  use Vitest.

## Tenants

Every app serves one [tenant](/personal-data/keys/#tenants), whose key lives in the [tenant key
store](/personal-data/keys/#the-tenant-key-store), apart from its database. `boot({ tenant })`
or `BOUNDA_TENANT` names it, `default` without either. To serve several tenants from one
deployment, each with its own database, export the configuration as a function of the tenant and
boot an app for each: one process per tenant, or several apps in one, each with its own
`boot({ tenant })`, which the [React Router](/guides/react-router-hosting/#tenants) and the
[Next.js](/guides/nextjs-hosting/#tenants) integrations do for you.
On Cloudflare every tenant is its own Durable Object. Give every database its own tenant name: a second database that claims a tenant whose key
belongs to another is refused at the start. Run `bounda migrate --tenant <name>` once per tenant's
database. When a tenant's service ends, [freeze it](/personal-data/freezing-a-tenant/) with
`bounda freeze-tenant`, which holds every instance's writes at once, [hand its data
back](/personal-data/handing-back-a-tenant/) with `bounda export-tenant`, then [forget
it](/personal-data/forgetting-a-tenant/) with `bounda forget-tenant`.

## Roles

`runtime.role` decides what a process does. The default is `all`, which is one process doing
everything — the right answer until it is not.

| Role | What `start()` does |
| --- | --- |
| `all` (default) | runs the dispatcher and the scheduled command worker |
| `web` | watches for a [restore](/personal-data/restores/) of the database, nothing else |
| `worker` | runs the dispatcher and the scheduled command worker |

[Serving HTTP](/guides/serving-requests/) is your server's business, not Bounda's: the role only decides whether this process also
does the background work. `web` and `worker` differ in that alone, and the names are there to make
a deployment readable.

```ts
import { defineConfig } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL! }),
  runtime: { role: process.env.BOUNDA_ROLE === "worker" ? "worker" : "web" },
});
```

Splitting them means a slow policy cannot compete with request handling for the event loop, and
the two scale separately. Commands still work in `web`: dispatching stores events, and the worker
picks up their consequences.

`runUntilIdle()` and `catchUpReadModels()` work in every role, which is what makes a `web`
process able to wait for its own writes without running the background loop.

A host with no background loop at all, such as a serverless function or a Durable Object, drives
the same work in slices. `runUntilIdle({ maxPasses })` stops after that many rounds and
resolves to `{ idle }`, `false` when work is left; `app.nextDueAt()` is the earliest moment a
scheduled command or a process deadline becomes due, or a retention has something to remove, or
`null`. Together they say when to come
back:

```ts
const { idle } = await app.runUntilIdle({ maxPasses: 20 });
const next = idle ? await app.nextDueAt() : new Date();
// arm a timer, an alarm or a cron trigger for `next`, if there is one
```

[Next.js on Vercel](/guides/nextjs-hosting/#on-vercel) and [Cloudflare](/adapters/cloudflare/#how-it-runs)
have it built in.

## More than one instance

Use PostgreSQL. SQLite has a single writer: a few processes on one file, such as a web process, a
worker and `bounda rebuild`, take turns at it, and that is as far as it goes. PostgreSQL is what
lets any number of instances run the `worker` role. Nothing needs to be told about the others:
instances coordinate through the database.

- Each policy or process run and each due scheduled command is claimed by one instance at a time,
  and only the instance holding the claim commits. A run that stalls past its lease loses it to
  another instance, which runs the work again, so what a handler does outside the store, such as
  calling an API, can happen twice.
- Each read model is projected by one instance at a time, exactly once per batch, so different
  read models spread over the instances but one read model is not made faster by more of them.
  If one falls behind, the lag gauge tells you, and the fix is a faster projection or a lighter
  read model.
- Appends take one lock per store, which bounds writes to what one connection can commit
  ([the ceiling](/concepts/how-it-runs/#the-ceiling-with-numbers)).
- The background jobs on personal data and dead letters, the backfill of what was written before
  its fields were marked, the rotation of the master key, the retention and the purge of resolved
  letters, each run in one instance at a time, under a lease in `bounda_checkpoints` that the others
  leave alone until it lapses, two minutes after the holder last renewed it, and that an instance
  stopping gives back. An instance that stalls past its lease stops at its next item, and the one
  that took the lease over goes on from what the store holds.

[At least once, and exactly once per batch](/concepts/delivery-guarantees/) says what each
promise covers, and [How Bounda runs](/concepts/how-it-runs/) why, and what the ceiling of one
store is.

## Reading your own writes

After a command returns, its events are stored but the read models have not caught up. A request
that writes and then renders needs to wait for the projections it is about to read:

```ts
import { readYourWrites } from "@bounda-dev/core";

const consistent = readYourWrites(app);
await consistent.commands.placeOrder({ orderId, customerId, total });
// a query here already sees the order
```

`readYourWrites` returns the same app with a `commands` facade that waits, before resolving, for
the read models the command changed, and a `forget` that waits the same for the read models that
handle `PersonalDataForgotten`. A command's result says where its events landed:
`eventTypes` and `position`, the place of the last one in the global stream. Only the read models
that project one of those types are waited for, and only until their checkpoint reaches that
position; the others do not change because of the command, so waiting for them would buy nothing.
A read model already there costs one checkpoint read. One behind is projected by the request when
no other process holds it; when the worker is busy with it, the request reads its checkpoint again
every `catchUp.pollInterval` instead of queueing on the lock, so it keeps no database connection
waiting. A
scheduled command resolves immediately, since there is nothing to catch up to yet, and commands
dispatched from inside the runtime — by a policy or a process — are not affected.

The wait is bounded: after `runtime.dispatcher.catchUp.timeout`, 2 seconds by default, the command
resolves anyway, a `read models did not catch up with the command in time` warning names the read
models still behind, and the page reads what is there. A stuck worker or a failing projection
makes a page stale; a read model that is backing off after failures
(see [A projection that keeps failing](/guides/rebuilding/#a-projection-that-keeps-failing)) is not waited for at
all. The timeout is checked between batches, so a projection that itself waits on something that
never answers holds the request past it: keep projections to their own database. This is
read-your-writes in the usual sense: you see your own writes, not necessarily everyone else's from
the same instant. Both settings are in [Configuration](/reference/configuration/runtime/#dispatcher).

`app.catchUpReadModels({ through: result })` is the primitive underneath. Without `through`, it
runs every projection until every read model reflects what is stored. Both leave policies,
processes and scheduled commands to the background.

The hosts Bounda brings take this as a setting rather than a call, `consistency`, which is
`"read-your-writes"` by default: `connect` and `createWorker` on
[Cloudflare](/adapters/cloudflare/#how-it-runs), and the
[React Router](/guides/react-router/#reading-what-you-just-wrote) integration. With
[Next.js](/guides/nextjs/#server-actions-dispatch) a command always waits.

## Tuning

The dispatcher runs passes on a timer, every `pollInterval`, each reading up to `batchSize` events
per subscriber. [Configuration](/reference/configuration/runtime/#dispatcher) lists every
`runtime.dispatcher` key with its default.

```ts
runtime: {
  dispatcher: {
    pollInterval: "50ms",
    idleInterval: "1m",
    batchSize: 500,
    projectionBatchTime: "500ms",
    backoff: { baseDelay: "1s", maxDelay: "30s" },
  },
}
```

With PostgreSQL the timer is a safety net, not the mechanism. Every append notifies the workers at
commit ([how](/adapters/postgresql/#how-it-stores-things)), so a pass runs the moment events land,
and once passes stop finding events the dispatcher waits `idleInterval` between polls. An idle
worker on PostgreSQL therefore costs a handful of queries a minute instead of ten passes a second
per subscriber, and a policy reacts in milliseconds. A notification lost to a dropped connection is
caught by the next idle poll, which is why the poll stays. The scheduled-command worker still polls
at `pollInterval`: due commands are a matter of time, not of new events.

SQLite and the in-memory adapter have no channel to listen on. SQLite polls at `pollInterval` as
before; the in-memory adapter notifies within the process, so a started app reacts to its own
appends without waiting for the timer.

A shorter `pollInterval` cuts the delay before a policy reacts where polling is the mechanism and
costs queries; a larger batch moves more events per pass and holds a claim for longer.

A projection batch keeps its transaction open for at most `projectionBatchTime`: past it, the batch
commits the events it got through and the rest are delivered next. On SQLite that transaction holds
the database's single writer, so commands wait for it; the limit keeps that wait short however many
events a batch carries. Rebuilds honour it too.

`backoff` sets how long a subscriber whose batches fail is left alone before the next try: see
[A projection that keeps failing](/guides/rebuilding/#a-projection-that-keeps-failing).

An aggregate whose streams grow without a period to close takes
[snapshots](/concepts/long-streams/#snapshots) with `runtime.overrides.<aggregate>.snapshot`; a
subscriber named `snapshot:<aggregate>` writes them in the background, and shows in the lag like
any other.

## Backups

Back up the database as the engine recommends: a copy of the SQLite file taken online, with
`VACUUM INTO` or the `.backup` command, or PostgreSQL's own tools. A backup holds every person's
key, wrapped under the tenant's key, which lives in the [tenant key
store](/personal-data/keys/#the-tenant-key-store) under the [master
key](/personal-data/keys/#a-master-key): keep both for as long as the backups, and back the
tenant key store up apart from the database. [Forgetting a
tenant](/personal-data/forgetting-a-tenant/) destroys its key there, which leaves every
backup of its database unreadable at once. Restoring one taken before someone was forgotten would
bring them back, so an app that declares personal data keeps a
[forget ledger](/personal-data/forget-ledger/) in another store, which forgets them again when
the app starts on the restored copy, or at once when the copy is restored under the
running app: every running instance finds that the database went back, and its background jobs
start over (see [restores](/personal-data/restores/)). Restored while the app was stopped,
the ledger tells it at the next start; an app that declares no personal data has no ledger, so
run `bounda restored`. Set the ledger's `keepFor` longer than the oldest backup you keep, and give
it a store at least as available as the database: while it is down, the app does not start, and
forgetting, restricting, redacting and disclosing fail with an error worth retrying. [Backups and restores](/guides/backups/)
has the steps for each engine.

## Data location

Deploy every database, the tenant key store, the forget ledger, the backups of each, and the app's
processes in the jurisdiction `bounda.config.ts` declares: `location: "eu"` on each adapter, or
`jurisdiction` on `cloudflare()`. The app refuses to start on a store that declares another place
than its storage, but it cannot see where a server or a host is: a declared location is yours to
keep true, and the record of processing repeats it. Change it before you deploy if your databases
run elsewhere than `create-bounda`'s `"eu"`. See [data location](/personal-data/transfers/).

## Observability

The runtime reports OpenTelemetry spans and metrics with no adapter to write: register an SDK
before `boot()` and they show up next to your HTTP server's. Alert on `bounda.dispatcher.lag`, the
gauge of how far each subscriber is behind. [Observability](/reference/observability/) lists every
span, attribute and metric. `bounda status` and `app.status()` keep answering while a store is
down, with what they could read and each part they could not
[marked](/reference/observability/): `bounda status` exits `2` then, so a scheduled check alerts.

## On Cloudflare

A Cloudflare app has no process to run and no role to pick: a Worker answers requests and a
Durable Object per tenant holds the store, with a keeper object per tenant holding its key and
forget ledger in the same [jurisdiction](/adapters/cloudflare/data-location/); deploy both classes. Commands update the read models before they answer,
unless the Worker asks for `"eventual"`; policies, processes and scheduled commands run in the
object's alarm. [The Cloudflare adapter](/adapters/cloudflare/) covers it, limits and cost
included.

## What is not there yet

Bounda is 0.x. [What is not there yet](/reference/limitations/) is the honest list of what a
production app might want and does not get today, each with why.
