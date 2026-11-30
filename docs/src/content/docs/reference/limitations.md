---
title: What is not there yet
description: What a production app might want from Bounda and does not get today, and why.
sidebar:
  order: 5
---

Bounda is 0.x, and this is the honest list of what a production app might want and does not
get today. Each item says why, so nobody discovers it the hard way:

- **Changing the shape of a process's state.** A process keeps its state in its own lifecycle
  events, so a change to that shape has the same problem an event payload has, and no
  `state.upcast.ts` yet. See
  [Changing an event's shape](/guides/changing-events/#what-is-not-covered-yet).
- **Renaming or removing an event type.** Upcasters change a payload, not a type. Keep the module,
  even if its `evolve` changes nothing. See
  [Changing an event's shape](/guides/changing-events/#what-is-not-covered-yet).
- **One trace per request.** Spans carry `bounda.correlation_id` but a policy's span is a separate
  trace from the command's, because it runs in a later pass. See
  [Observability](/reference/observability/).
- **Notifications for scheduled commands.** The worker that runs due commands polls at
  `pollInterval`; only the event dispatcher is woken by `NOTIFY`. See
  [Tuning](/guides/deployment/#tuning).
- **Every read of a field kept in the clear in the access log.** See [The access log](#the-access-log).
- **Restricted rows out of every read.** See [Restricted rows](#restricted-rows).
- **The moments after a restore made by hand under a frozen or forgotten tenant.** `bounda restore`
  refuses a frozen tenant and keeps the fence the database holds. A copy put back with the
  engine's own tools, `pg_restore` or a file copied over SQLite's, brings back the fence the copy
  held, and the app raises it again from the tenant key store's record, which the restore left
  alone (see [Freezing a tenant](/guides/personal-data/#freezing-a-tenant)): at its next start, the
  next pass of an instance that runs a worker, or the next look of one that does not. A write that
  lands before then lands. An app without `runtime.personalData.tenantKeys` and without personal
  data keeps no such record, so a copy taken before a freeze takes writes again until the next
  `freezeTenant`. Restore with `bounda restore`.
- **A ledger of your own without `readLanded`** is read by time, from fifteen minutes before the
  time of the last entry the database applied: an entry that lands later than that, as one whose
  call was given up for the ledger's timeout, is never read. Bounda's ledgers hand their entries
  out in the order they took them. See
  [the forget ledger](/guides/personal-data/#the-forget-ledger).
- **A Workers KV write still under way when its object is reset.** The KV ledger reads no entry
  put after a write of its object's own still under way, which the object holds in memory. A reset,
  by a restore of the object's storage, an eviction or a deploy, leaves the next object holding
  none of them, and a put whose object is gone may land at any time after: Cloudflare documents no
  bound on when a put lands ([how KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/),
  [Workers limits](https://developers.cloudflare.com/workers/platform/limits/)), and a reset does
  not take back one already sent. A write that lands below where the next object has read, less
  the minute KV may take to list a key, is never read. A strict app loses nothing by it: KV took
  every intention before its commit, and what is under way is a copy of one, or an intention whose
  call failed. One that is not strict loses to a restore a forgetting, restriction, redaction or
  disclosure whose writes KV did not take within the ledger's `timeout`, as it loses one KV never
  takes; without a restore the `forget-ledger` subscriber copies the forgettings, restrictions and
  redactions again. Nothing but the put itself records such a write outside the restored storage,
  so no record written before it would outlive the reset either. Strict
  or not, a key KV lists more than that minute after it was put, which Cloudflare allows, is read
  only if the database has not read past it, less the minute, by the time KV lists it. Use
  `durableObjectForgetLedger` where none of this is acceptable: its keeper numbers each write as it
  commits, which every read sees at once, and refuses one behind its fence.
- **Ledger entries no app reads.** A ledger moved without its entries leaves them in the store it
  left, which the app's reconciliation reads only while the configuration names it among
  `formerForgetLedgers`, from the cursor the database keeps of it: an entry there from before that
  cursor, as one landed below it, and every entry of a store the configuration does not name, no
  app reads. `bounda forget-ledger prune --all-tenants` prunes them there and names a tenant whose
  database has not applied one that something still applies,
  [`bounda forget-ledger stranded`](/reference/cli/#bounda-forget-ledger-stranded-and-bounda-forget-ledger-apply)
  lists them and `bounda forget-ledger apply` applies them again, but by hand. A copy taken between
  an entry's time and when it was applied again needs nothing by hand: the ledger keeps the record
  of the application `keepFor` from when it was made, and the copy's reconciliation applies the
  entry again from it; a copy older than `keepFor` from then is not covered, as no copy older than
  `keepFor` is. A committed entry the database lacks that nothing applies any more stays in the
  store left behind, for the restore it tells. A tenant's entries in a store its definition opens
  only for another tenant are reached through that tenant's ledger, by `forTenant`: a ledger of
  your own that picks a store by tenant without it leaves them unreached, named by the commands
  but neither listed nor pruned. A store no configuration names any more, as `forgetLedger.store`
  or among `formerForgetLedgers`, is not reached at all: name the store a ledger moved from among
  `formerForgetLedgers` until it holds nothing. On Cloudflare no command applies by hand what a
  store left behind holds, since `bounda forget-ledger stranded` and `apply` open the tenant's
  database, which only its object opens: there, name every store a ledger moved from among
  `formerForgetLedgers`, whose entries the object's reconciliation applies. A copy is a store of its own, read from its first entry, when the
  configuration names it otherwise than the store it was copied from, as an adapter with other
  options or a definition whose `storeId` is other text: the mark that tells a store apart
  (`forget-ledger:store`) is kept under a name of the configuration's. A copy reached through the
  same configuration, as a server a name moved to, or opened by a definition that gives no
  `storeId` as text, shares the original's mark: while an instance still writes the original, it
  moves the cursor the two share past what the copy takes meanwhile; `bounda forget-ledger
  stranded` lists it, with the writes the copy lacks. A ledger moved without its entries starts a
  store of its own. See
  [Keeping the ledger short](/guides/personal-data/#keeping-the-ledger-short) and
  [Moving the ledger](/guides/personal-data/#moving-the-ledger).
- **Copies of a tenant's key no configuration reaches.** A tenant key store is reached only through
  a configuration that names it, as `tenantKeys` or among `formerTenantKeys`: a record holds the
  key, not where it was kept before. A store no configuration names any more is not read at all,
  so a copy of a tenant's key there stays, under the master key, until the store is cleared by
  hand, and a tenant whose only record is there starts with a key made anew, that record left the
  only key of its data. Name the store a tenant moved from among `formerTenantKeys`, where its start
  finds the record and moves it, until `bounda tenant-key status` finds no copy in it; see
  [Moving a tenant's key to another store](/guides/personal-data/#moving-a-tenants-key-to-another-store).
  KV stores and keepers are read from a Worker alone, through
  [`createWorker`'s `scheduled`](/adapters/cloudflare/#moving-tenant-keys), never from the Node CLI.
- **A copy holding another lineage of keys.** A copy is removed without `--despite-lost-keys` only
  when the store in force holds or retired every version and file key it holds; it records those
  `retireTenantKeys` retires from this release on. A version retired before, or written to the
  store left after the move, reads as another lineage of keys, and its copy stays until
  `--despite-lost-keys` removes it.
- **A store of your own defined anew for each tenant.** Without `storeId`, each definition of a
  forget ledger or a tenant key store is a store of its own, so `bounda forget-ledger prune
  --all-tenants` prunes it once per tenant it holds and per tenant whose configuration defines it,
  and `bounda tenant-key status` counts it once per definition. Give it a `storeId`, or define it
  outside the function. A forget ledger's definition that opens another store depending on the
  tenant must give a `storeId`, or every store it opens reads as one, and a tenant's entries left
  in another tenant's store are read where they are not.
- **Several tenants in one database.** A tenant is a database with its own key: tenants that share
  tables, told apart by a column, cannot be forgotten one at a time by destroying a key. Give each
  its own database, schema or Durable Object. See [Tenants](/guides/personal-data/#tenants).
- **A forgotten tenant's clear columns in old copies.** Forgetting a tenant deletes its read models'
  rows. A SQLite file is encrypted under the tenant's key, so no copy of it opens; a copy of a
  PostgreSQL database keeps a column marked `.personal({ clear: true })`, and every field not
  marked `.personal()`, for as long as the copy is kept, since PostgreSQL has no encryption under a
  key per tenant ([PostgreSQL
  wiki](https://wiki.postgresql.org/wiki/Transparent_Data_Encryption)); a Durable Object's
  point-in-time history keeps them for 30 days ([Cloudflare's
  documentation](https://developers.cloudflare.com/durable-objects/api/storage-api/)). A copy
  restored under the app is forgotten again before it serves anything. It is what `clear` costs:
  seal the column instead. A field of an event the registry does not mark `personal()` stays
  readable in every copy, as Bounda cannot tell it describes anyone. Mark every field that does.
  See [In the clear](/guides/personal-data/#in-the-clear).

## The access log

The [access log](/guides/personal-data/#who-opened-what) records what Bounda hands out through a
client. A read model's fields [sealed at rest](/guides/personal-data/#sealed-at-rest) open for
nothing else, so whatever goes around a client reads them as ciphertext; what the log does not see
is what is not sealed:

- **Fields kept in the clear.** A field marked `.personal({ clear: true })` is stored as it is, so
  a route that opens the read model's database, a script on its tables, or a query's `client.raw`
  reads it without a record; a query that takes `client.raw` on such a read model is recorded with
  `unattributed: true`, naming only whom it declares with `client.rawReadOf`.
- **Read models without personal fields.** A query of one is not recorded, even when its rows
  hold a person's id: an id alone is what every event already carries. One whose port's answer or
  raw read names someone is.
- **Calls refused before they are known to read personal data.** A query whose name no read model
  serves, an actor that `as` refuses, a request a host refuses before it reaches the app, and a
  call of a [forgotten tenant](/guides/personal-data/#forgetting-a-tenant), refused because
  nothing of it is left to read, reach no operation the access log records. The [host
  log](/guides/personal-data/#refused-requests) records them instead, with the limits
  [below](#the-host-log).
- **The global stream.** `app.events.read()` hands out events as stored, personal fields
  encrypted, so it opens nothing and is not recorded; what decrypts them, such as a projection,
  is the runtime's own work.
- **What a port that declares no recipient sends out.** A port that declares a
  [recipient](/guides/personal-data/#recipients) has each disclosure recorded, as `disclosure`;
  one that declares none is, to Bounda, a port that sends no personal data out.
- **A change whose process dies before its record.** A [forgetting, a restriction, a redaction,
  a prune, a purge, keys destroyed, or an entry a ledger such as Workers KV will erase on its
  own](/guides/personal-data/#erasures-restrictions-and-redactions) is recorded once it commits,
  so one whose process dies in between has none. A person's
  forgetting, restriction and redaction leave their event in the store, naming whoever acted, and
  the forget ledger's entry with it; a record taken first would claim changes that never
  committed. A prune, a purge, a retirement of the tenant's older keys and a reseal's destruction
  of keys leave no event, and the store says only that what went is gone. Work of the runtime
  whose record the hook fails to take goes on, the record logged at `error` instead of reaching
  the sink. A tenant's forgetting is the exception: [recorded
  once](/guides/personal-data/#a-forgetting-recorded-once) by another instance when its call dies,
  and twice, with the same `eventId`, only when a process dies after the hook took the record and
  before the tenant key store dropped it, or the tenant key store does not answer then.
- **A starting tenant that is no name.** `removeStaleTenantKeys` refuses a `tenant` of `""` before
  it knows which tenant a record would go to, and records nothing, as `as` refuses an actor.

## The host log

The [host log](/guides/personal-data/#refused-requests) records what the hosts Bounda ships, and
the app itself, refuse. What it does not see:

- **Refusals outside them.** A reverse proxy, the platform, React Router's own `404` for a path no
  route matches, a middleware mounted before `boundaMiddleware`, and a `fetch` of your own over
  `connect` refuse requests Bounda never sees; such a host records its own with `hostLogOf`.
- **A Durable Object that cannot answer.** An object whose app failed to start refuses every call
  with `ConfigurationError`, and RPC itself can fail on the way: those are failures of the host,
  logged as errors, not refusals of a request.
- **What a query or command name is on Node.** In-process, `app.queries.nope` does not exist, so
  calling it is a `TypeError` in your code, not a refusal: only the Durable Object, which takes
  names over RPC, records `unknown-command` and `unknown-query`.
- **A forgetting met part way through a streamed export.** `streamPersonalData` and `exportTenant`
  record a forgetting that refuses them as they start; one another instance makes while the
  stream is read stops it with `TenantForgottenError` on the page it reaches, which the access log
  records as `failed`, and the host log does not.
- **Why a tenant function threw.** `tenant-unresolved` is recorded whatever made it throw: a
  request it refuses, or an `app/tenant.ts` that does not import. Read the host's error log beside
  it to tell them apart.
- **The tenant of an actor refused on Cloudflare.** React Router's Cloudflare host names the tenant
  on the request's first call, after the actor: an `actor-unresolved` or `actor-invalid` there has
  `tenant: null`.

## Restricted rows

A [restriction](/guides/personal-data/#restricting-processing) leaves a person's rows out of what a
query reads through its `table` and its `client`, and nothing opens their sealed values without a
basis named:

- **Fields kept in the clear** are read as they are by code that reads a read model directly and by
  a query's `client.raw`, which refuses only the restricted persons `client.rawReadOf` names.
- **SQL a query writes** leaves the rows out in the database through `client.unrestricted()`, which
  `client.get` and `client.all` require in every statement. They check only that one is there, not
  what the statement does with it: one that reads the table under a second alias needs it on that
  one too, one that puts it beside an `OR` lets the rows reach a `COUNT` or a `SUM` (a row it
  answers is still dropped), and one through `client.raw`, the driver, leaves the rows out only
  when it holds it.

## What it does get

What a production app does get, and where it is explained:
[rebuilding a read model](/guides/deployment/#rebuilding-a-read-model) without taking it offline,
[forgetting a person](/guides/personal-data/) without deleting an event, each
[category](/guides/personal-data/#categories) of their data with its basis and retention, what an
exemption from erasure keeps kept, [their objections](/guides/personal-data/#after-an-objection) to
direct marketing and research honoured,
[exporting their data](/guides/personal-data/#exporting-a-persons-data), read models included,
their read models' fields [sealed at rest](/guides/personal-data/#sealed-at-rest) with blind indexes
to look them up,
[recording who opened it](/guides/personal-data/#who-opened-what) and
[restricting their processing](/guides/personal-data/#restricting-processing) without losing a
reaction, [correcting it](/guides/personal-data/#correcting-a-persons-data) so the wrong value is
read nowhere, [forgetting them](/guides/personal-data/#retention) after a retention or when a purpose
ends, their keys [wrapped under their tenant's key](/guides/personal-data/#where-the-keys-live)
and a master key, kept out of the database and out of JavaScript memory, a whole tenant
[handed back](/guides/personal-data/#handing-a-tenant-back) to its controller and
[forgotten](/guides/personal-data/#forgetting-a-tenant) in every copy by destroying its key, their forgetting [applied again](/guides/personal-data/#backups) when a backup is
restored, and [found](/guides/personal-data/#restores) whether restored under the running app or while it was stopped,
what was written before a field was marked [sealed in
place](/guides/personal-data/#marking-a-field-later), [the status of the background
work](/reference/cli/#bounda-status) and [migrations run before a deploy](/reference/cli/#bounda-migrate),
[dead letters with a way out](/guides/dead-letters/), [upcasters](/guides/changing-events/) for
events whose payload changed, [snapshots](/concepts/long-streams/#snapshots) whose validity the
runtime checks itself, [observability](/reference/observability/) through OpenTelemetry, and a
dispatcher that reacts in milliseconds on PostgreSQL.
