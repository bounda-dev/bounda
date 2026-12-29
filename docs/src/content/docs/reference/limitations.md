---
title: What is not there yet
description: What a production app might want from Bounda and does not get today, and why.
---

Bounda is 0.x. This is the list of what a production app might want and does not get today, so nobody
discovers it the hard way. Each has its reason, and what to do meanwhile when there is something.

| What | In one line |
| --- | --- |
| [Moving an event type to another aggregate](#moving-an-event-type-to-another-aggregate) | It is renamed within its own |
| [One trace per request](#one-trace-per-request) | A policy's span is a trace apart from its command's |
| [Notifications for scheduled commands](#notifications-for-scheduled-commands) | Their worker polls |
| [Several tenants in one database](#several-tenants-in-one-database) | Each tenant needs its own |
| [A restore by hand under a frozen or forgotten tenant](#a-restore-by-hand-under-a-frozen-or-forgotten-tenant) | A write can land before the app raises the fence again |
| [An accepted declaration in a restored copy](#an-accepted-declaration-in-a-restored-copy) | Without a forget ledger, nothing tells what was accepted since |
| [A forgotten tenant's clear columns in old copies](#a-forgotten-tenants-clear-columns-in-old-copies) | PostgreSQL copies and a Durable Object's history keep them |
| [A read model in a database no longer configured](#a-read-model-in-a-database-no-longer-configured) | Its table stays, and no forgetting reaches it |
| [Ledger entries no app reads](#ledger-entries-no-app-reads) | Those left behind when a ledger moves |
| [Copies of a tenant's key no configuration reaches](#copies-of-a-tenants-key-no-configuration-reaches) | Those in a store nothing names any more |
| [A key copy of another lineage](#a-key-copy-of-another-lineage) | It stays until `--despite-lost-keys` |
| [A store of your own defined anew for each tenant](#a-store-of-your-own-defined-anew-for-each-tenant) | Without `storeId` it counts as many |
| [A database someone else writes to](#a-database-someone-else-writes-to) | They cannot read what is sealed, but can change what is not and bring back someone forgotten |
| [Persons who share an id](#persons-who-share-an-id) | They are one person: exported, restricted and forgotten together |
| [A copy in someone else's row](#a-copy-in-someone-elses-row) | Told only while it reads as it was, and followed by a forgetting alone |
| [A person's id after a forgetting](#a-persons-id-after-a-forgetting) | It stays, so it must say nothing about them |
| [A retention of each record](#a-retention-of-each-record) | It counts from the person's last activity, not from each record's date |
| [A choice of what counts as activity](#a-choice-of-what-counts-as-activity) | Every event that names the person does |
| [A hold for a claim of your own](#a-hold-for-a-claim-of-your-own) | The retention forgets what you need for it |
| [What a person did as an actor](#what-a-person-did-as-an-actor) | Their export does not hold it, nor the access log's records |
| [A withdrawal that is remembered](#a-withdrawal-that-is-remembered) | A forgotten category fills again at the next write |
| [What the access log does not see](#the-access-log) | Reads that go around the app's client |
| [What the host log does not see](#the-host-log) | Refusals made before Bounda |
| [What a restriction does not cover](#restricted-rows) | Fields in the clear read directly, and SQL that skips its check |

## Events and work

### Moving an event type to another aggregate

A type is [renamed](/guides/renaming-events/#renaming-an-event-type) within its aggregate, whose streams
keep its events. See [changing an event's shape](/guides/changing-events/#what-is-not-covered-yet).

### One trace per request

Spans carry `bounda.correlation_id`, but a policy's span is a separate trace from the command's, because
it runs in a later pass. See [observability](/reference/observability/).

### Notifications for scheduled commands

The worker that runs due commands polls at `pollInterval`. Only the event dispatcher is woken by
`NOTIFY`. See [tuning](/guides/deployment/#tuning).

## Tenants

### Several tenants in one database

A tenant is a database of its own, and [an app of another refuses to start on
it](/personal-data/keys/#a-database-serves-one-tenant). Tenants that share tables, told apart by a
column, cannot be forgotten one at a time by destroying a key. Give each its own database, schema or
Durable Object. A read model with a database of its own is not checked: two tenants whose
configuration names the same one share it. See [tenants](/personal-data/keys/#tenants).

## Backups and copies

### A restore by hand under a frozen or forgotten tenant

`bounda restore` refuses a frozen tenant and keeps the fence the database holds. **Restore with it.**

A copy put back with the engine's own tools, `pg_restore` or a file copied over SQLite's, brings back
the fence the copy held. The app raises it again from the tenant key store's record, which the restore
left alone (see [freezing a tenant](/personal-data/freezing-a-tenant/)), and a write that lands before
then lands. It does so at the first of:

- its next start;
- the next pass of an instance that runs a worker;
- the next look of one that does not.

An app without `runtime.personalData.tenantKeys` and without personal data keeps no such record, so a
copy taken before a freeze takes writes again until the next `freezeTenant`.

### An accepted declaration in a restored copy

A database restored from a backup holds the personal data declaration it had
[accepted](/personal-data/changing-the-declaration/) then, and only a forget ledger tells what was
accepted since. Without one:

- Deploy a retention of `30d`, change it to `6y`, then back to `30d`, which waits to be accepted.
  Restored from a copy of the first `30d`, the database applies it without asking.
- A database restored from before it accepted any accepts what the code declares.

Before you restore such a copy, deploy the declaration you want in force.

### A forgotten tenant's clear columns in old copies

Forgetting a tenant deletes its read models' rows. What an old copy still shows depends on where it is:

| Copy of | What it keeps |
| --- | --- |
| A SQLite file encrypted under the tenant's key | Nothing: no copy of it opens |
| A PostgreSQL database | Columns marked `.personal({ clear: true })`, and every field not marked `.personal()`, as long as the copy is kept: PostgreSQL has no encryption under a key per tenant ([PostgreSQL wiki](https://wiki.postgresql.org/wiki/Transparent_Data_Encryption)) |
| A Durable Object, its point-in-time history | The same, for 30 days ([Cloudflare's documentation](https://developers.cloudflare.com/durable-objects/api/storage-api/)) |

A copy restored under the app is forgotten again before it serves anything.

It is what `clear` costs: seal the column instead. A field of an event that the registry does not mark
`personal()` stays readable in every copy too, as Bounda cannot tell it describes anyone. Mark every
field that does. See [in the clear](/personal-data/read-models/#in-the-clear).

### A read model in a database no longer configured

The table of a read model you [rename, delete or
move](/personal-data/read-models/#a-read-model-renamed-or-deleted) is dropped by the first forgetting it misses, in
the storage's database and in every one a read model of the app lives on. These are left to you, to drop by hand:

- one in a database no read model of the app lives on any more, which the app never opens;
- one in a database of read models whose last event the stream does not hold, as when the stream was
  restored from before it, or another app keeps its read models there: the runtime cannot tell whose it is.
  `forgetTenant` leaves it too. Both log its name;
- one that a foreign key of your own references, whose rows its deletion could take along: the log says so at
  `error`.

A materialized view of your own on PostgreSQL keeps what it copied until you refresh it.

## Ledgers and keys that moved

### Ledger entries no app reads

A ledger moved without its entries starts a store of its own and leaves them in the store it left.
**Name that store among `formerForgetLedgers` until it holds nothing**, and the app's reconciliation
reads it, from the cursor the database keeps of it. See [moving the
ledger](/personal-data/moving-the-ledger/) and [keeping it
short](/personal-data/ledger-upkeep/#keeping-the-ledger-short).

What no app reads, and what to do:

| Entries | What reaches them |
| --- | --- |
| In a store named among `formerForgetLedgers`, from before its cursor, as one that landed below it | The commands [below](#by-hand), by hand |
| In a tenant's store that its definition opens only for another tenant | That tenant's ledger, by `forTenant`. A ledger of your own that picks a store by tenant without it leaves them unreached: the commands name them, and neither list nor prune them |
| In a store no configuration names, as `forgetLedger.store` or among `formerForgetLedgers` | Nothing. Name it |

#### By hand

- [`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded) lists
  them.
- `bounda forget-ledger apply` applies them again.
- `bounda forget-ledger prune --all-tenants` prunes them there, and names a tenant whose database has not
  applied one that something still applies.

A committed entry the database lacks that nothing applies any more stays in the store left behind, for
the restore it tells.

**On Cloudflare** nothing applies them by hand, since `stranded` and `apply` open the tenant's database,
which only its object opens. There, name every store a ledger moved from among `formerForgetLedgers`:
the object's reconciliation applies them.

#### A backup older than an entry applied by hand

A copy taken between an entry's time and when it was applied again needs nothing by hand. The ledger
keeps the record of the application `keepFor` from when it was made, and the copy's reconciliation
applies the entry again from it. A copy restored once that record is gone is not covered, as no copy
older than `keepFor` is.

#### A copy of the ledger

Whether a copied ledger is a store of its own depends on the mark that tells a store apart,
`forget-ledger:store`, kept under a name of the configuration's:

| The copy | Is |
| --- | --- |
| Named otherwise than the store it was copied from: an adapter with other options, or a definition whose `storeId` is other text | A store of its own, read from its first entry |
| Reached through the same configuration, as a server a name moved to, or opened by a definition that gives no `storeId` as text | The same store, with the original's mark |

In the second case, while an instance still writes the original, it moves the cursor the two share past
what the copy takes meanwhile. `bounda forget-ledger stranded` lists it, with the writes the copy lacks.

### Copies of a tenant's key no configuration reaches

A tenant key store is reached only through a configuration that names it, as `tenantKeys` or among
`formerTenantKeys`: a record holds the key, not where it was kept before. A store that none names is not
read at all:

- a copy of a tenant's key there stays, under the master key, until the store is cleared by hand;
- a tenant whose only record is there starts with a key made anew, and that record is left the only key
  of its data.

**Name the store a tenant moved from among `formerTenantKeys`**, where its start finds the record and
moves it, until `bounda tenant-key status` finds no copy in it. See [moving a tenant's key to another
store](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store).

KV stores and keepers are read from a Worker alone, through [`createWorker`'s
`scheduled`](/adapters/cloudflare/keys/#moving-tenant-keys), never from the Node CLI.

### A key copy of another lineage

A copy of a key is removed without `--despite-lost-keys` only when the store in force holds or retired
every version and file key it holds. The store records those `retireTenantKeys` retires from this
release on.

A version retired before, or written to the store left after the move, reads as another lineage of keys.
Its copy stays until `--despite-lost-keys` removes it.

### A store of your own defined anew for each tenant

Without `storeId`, each definition of a forget ledger or a tenant key store is a store of its own. So:

- `bounda forget-ledger prune --all-tenants` prunes it once per tenant it holds and per tenant whose
  configuration defines it;
- `bounda tenant-key status` counts it once per definition.

Give it a `storeId`, or define it outside the function.

A forget ledger's definition that opens another store depending on the tenant **must** give a `storeId`.
Otherwise every store it opens reads as one, and a tenant's entries left in another tenant's store are
read where they are not.

## A database someone else writes to

A write that goes around the app, with a leaked connection string or in a copy altered before it is
restored, is not detected as such. This is what whoever makes one gets without the app's keys:

| They try to | What happens |
| --- | --- |
| Read a sealed value | They cannot |
| Have the app open it in another record or field, or for someone else | It [does not open there](/personal-data/keys/#a-value-opens-only-where-it-was-sealed) |
| Put a record back as it was before | It opens, as it was sealed there |
| Put back the key of someone forgotten, from a copy taken before | The app reads that person again, and the forget ledger does not notice: the database holds their forgetting already. It stops working once the tenant's key is [rotated and the older version retired](/personal-data/rotating-keys/#rotating-the-tenants-key) |
| Change what is in the clear: an amount, the customer a command names beside a sealed address, the order or the number of the events | The app takes it for what happened. If it decides who sees a record by a field in the clear, it shows the record to whom that field now says |
| Remove a value or a key | It reads as forgotten |

So keep write access to the database to the app and to who operates it. A signature over the whole
history, which would tell such a change, is not there yet.

## Persons and their data

### Persons who share an id

A person is an id, whichever aggregate or field it came from. A `customer` 42 and a `driver` 42 share
their keys: exporting one hands over the data of both, and forgetting one erases both. Nothing refuses
it, since two aggregates of one person are meant to share it. **Give each person an id no other person
of the app has.** See [whose id it is](/personal-data/marking/#whose-id-it-is).

### A copy in someone else's row

What a projection writes into one person's row of another's
[goes with either](/personal-data/read-models/#copied-from-another-person), and what it writes in a column
of [another category](/personal-data/read-models/#copied-from-another-category) with either category. The
runtime tells both by the text, so it does not follow:

- **A value transformed**: the initials of a name, a hash, a date written another way. It is the row's
  person's alone, in the column's category.
- **A boolean.** A yes says nothing of whose it is.
- **What your own SQL copies or changes**: an `UPDATE … SELECT` through `client.raw`, or a column in
  the clear that a statement answers under another name, without the field marked `.person()`, or
  beside columns of another row, as a join or an aggregate may. Nor what your SQL reads while the read
  model is [rebuilt](/guides/rebuilding/), as it then reads the table in use. In a projection, read it
  through `table`.
- **What an earlier event gave.** A projection that keeps a value in a variable of its own, or reads it
  from somewhere other than its `table`, wrote it from nowhere the runtime saw.

The state of a [process](/personal-data/marking/#in-a-processs-state) follows what a step copies from
another category of the person it names, with the same limits, and never what it copies of someone else:
that is the state's person's alone. A field a step leaves holding the same text goes on being of the
category it came from, also when its event gives that text in a third one, since nothing tells whether
the step took it from there. And what an upcast of the state copies from one field to another is of the
second one's category alone.

It also takes for a copy what only reads the same: a projection that reads Ana's row, whose city is
`Lima`, and writes in Bob's a text of its own that says `Lima` binds that text to Ana too, unless Bob's
row or his field of the event says it as well.

And only a forgetting follows a copy in someone else's row. A [restriction](/personal-data/restricting/) of the other person leaves
the copy to be read in the row it is in, and their [export](/personal-data/exporting/) does not hold
it: the export of the row's person does. **Store the other person's id and read their row in the
query** where that matters.

### A person's id after a forgetting

A forgetting destroys what the id leads to, not the id. It stays in:

- the events that name the person, and their stream `bounda:<personId>`;
- the rows of `bounda_persons`, and the forget ledger's entries until they are pruned;
- the read models that keep it in a column of their own;
- the app's logs, its spans and the [access log's records](/personal-data/access-log/#records-that-name-a-person),
  for as long as you keep them.

A provider that a port gave only the id [is not recorded as a
recipient](/personal-data/recipients/#what-was-disclosed), so it is not told of the forgetting either.

**Use an id that says nothing**, such as a UUID. With an email address as the id there is no forgetting.
When a provider keeps something under the id, tell it from a policy on `PersonalDataForgotten`.

### A retention of each record

A [retention](/personal-data/retention/#each-category-for-its-own-time) counts from the person's last
activity, and a category has one key per person. So an old invoice lasts as long as its customer keeps
coming back, past the term the law asked for. **Keep what expires on [a date of its
own](/personal-data/retention/#data-that-expires-on-a-date-of-its-own) behind a port.**

### A choice of what counts as activity

Every event that names the person starts their retention again, a monthly statement or an edit by your
staff included, so someone dormant may never expire. An event whose type marks no field does not, even
their own login. **To choose the events yourself, [forget from a
process](/personal-data/retention/#what-counts-as-activity).**

### A hold for a claim of your own

The retention forgets someone's data when it ends, though you need it for a legal claim against them.
Only a restriction holds it, and that is the person's right, not yours. **Choose a retention that covers
the time to claim, and [copy what an open claim
needs](/personal-data/retention/#data-you-need-for-a-claim-of-your-own).**

### What a person did as an actor

The [export](/personal-data/exporting/#what-it-leaves-out) holds the events about the person. It leaves
out those they caused, where they are the `actor`, and the access log's records that name them. **For
someone who works in the app, add both by hand.**

### A withdrawal that is remembered

`forget(person, { categories })` erases a category, and the next event that carries one of its fields
seals it under a new key. An old list imported again brings back what the person withdrew. **[Record the
withdrawal](/personal-data/forgetting/#after-a-withdrawn-consent) as an event, and check it before you
write.**

## The access log

The [access log](/personal-data/access-log/) records what Bounda hands out through a client. A read
model's fields [sealed at rest](/personal-data/read-models/#sealed-at-rest) open for nothing else, so
whatever goes around a client reads them as ciphertext. The log does not see:

- **Fields kept in the clear.** A field marked `.personal({ clear: true })` is stored as it is. A route
  that opens the read model's database, a script on its tables or a query's `client.raw` reads it
  without a record. A query that takes `client.raw` on such a read model is recorded, with
  `unattributed: true`, and names only whom it declares with `client.rawReadOf`.
- **Read models without personal fields.** A query of one is not recorded, even when its rows hold a
  person's id: an id alone is what every event already carries. One whose port's answer or raw read names
  someone is.
- **Calls refused before they are known to read personal data.** A query whose name no read model
  serves, an actor that `as` refuses, a request a host refuses before it reaches the app, and a call of a
  [forgotten tenant](/personal-data/forgetting-a-tenant/), refused because nothing of it is left to read.
  The [host log](/personal-data/host-log/) records them instead, with [limits of its
  own](#the-host-log).
- **The global stream.** `app.events.read()` hands out events as stored, with personal fields encrypted,
  so it opens nothing. What decrypts them, such as a projection, is the runtime's own work.
- **What a port sends out without saying so.** A port that exports
  [`sendsPersonalData`](/personal-data/recipients/) has each disclosure recorded, as `disclosure`. One
  that does not is, to Bounda, a port that sends none out, and so is an implementation whose `recipient`
  is `null`. Nor does it see a call to [what a port hands back](/personal-data/recipients/#what-was-disclosed),
  such as a client.
- **A starting tenant that is no name.** `removeStaleTenantKeys` refuses a `tenant` of `""` before it
  knows which tenant a record would go to, and records nothing, as `as` refuses an actor.

### A change whose process dies before its record

A [forgetting, a restriction, a redaction, a prune, a purge, keys destroyed, or an entry a ledger of
your own will erase on its own](/personal-data/access-log-changes/) is
recorded once it commits, since a record taken first would claim changes that never committed. So one
whose process dies in between has none. What is left of it:

| Change | What says it happened |
| --- | --- |
| A person's forgetting, restriction or redaction | Their event in the store, naming whoever acted, and the forget ledger's entry with it |
| A prune, a purge, a retirement of the tenant's older keys, a reseal's destruction of keys | No event. The store says only that what went is gone |

A tenant's forgetting is the exception: when its call dies, another instance records it
([once](/personal-data/access-log-changes/#a-forgetting-recorded-once)).
Each later call of `forgetTenant` leaves a record of its own, with the same `eventId`. Apart from those,
it is recorded twice only when a process dies after the hook took the record and before the tenant key
store dropped it, or when the tenant key store does not answer then.

Work of the runtime whose record the hook fails to take goes on: the record is logged at `error` instead
of reaching the sink.

## The host log

The [host log](/personal-data/host-log/) records what the hosts Bounda ships, and the
app itself, refuse. It does not see:

- **Refusals outside them.** A reverse proxy, the platform, a framework's own `404` for a path no route
  matches, a middleware that runs before Bounda's and a server of your own refuse requests Bounda never
  sees. A host you write records its own with `hostLogOf`.
- **A Durable Object that cannot answer.** An object whose app failed to start refuses every call with
  `ConfigurationError`, and RPC itself can fail on the way. Those are failures of the host, logged as
  errors, not refusals of a request.
- **An unknown query or command on Node.** In-process, `app.queries.nope` does not exist, so calling it
  is a `TypeError` in your code, not a refusal. Only the Durable Object, which takes names over RPC,
  records `unknown-command` and `unknown-query`.
- **A forgetting met part way through a streamed export.** `streamPersonalData` and `exportTenant` record
  a forgetting that refuses them as they start. One that another instance makes while the stream is read
  stops it with `TenantForgottenError` on the page it reaches. The access log records that as `failed`,
  and the host log does not.
- **Why a tenant function threw.** `tenant-unresolved` is recorded whatever made it throw: a request it
  refuses, or a bug in it, such as a module it imports that fails. Read the host's error log beside it to
  tell them apart.
- **The tenant of an actor refused by `@bounda-dev/react-router` on Cloudflare.** It names the tenant on
  the request's first call, after the actor. An `actor-unresolved` or `actor-invalid` there has
  `tenant: null`.

## Restricted rows

A [restriction](/personal-data/restricting/) leaves a person's rows out of what a query reads through its
`table` and its `client`, and nothing opens their sealed values without a basis named. It does not cover:

- **Fields kept in the clear.** Code that reads a read model directly reads them as they are, and so does
  a query's `client.raw`, which refuses only the restricted persons `client.rawReadOf` names.
- **What a query's own SQL does with the check.** SQL a query writes leaves the rows out in the database
  through `client.unrestricted()`, which `client.get` and `client.all` require in every statement. They
  check only that one is there:
  - a statement that reads the table under a second alias needs it on that one too;
  - one that gives it [`matching`](/personal-data/read-models/#in-sql-you-write) without a sealed field
    it mentions may tell of a value that was kept. `SELECT c.email__index AS ix` answers its blind index,
    the same for every row with that value, and `SELECT CASE WHEN c.email__index = '…' THEN 1 END AS hit`
    whether it is the one compared. With `email` in `matching`, neither answers the row. The value itself
    still reads as `null`, and a row that shows its key or its sealed text under another name is dropped;
  - one that puts it beside an `OR` lets the rows reach a `COUNT` or a `SUM`. A row it answers is still
    dropped;
  - one through `client.raw`, the driver, leaves the rows out only when it holds it. Nothing hides or
    drops what it answers, so `SELECT *` with `matching: []` shows the blind index, the key and the sealed
    text of what was kept: name in `matching` every sealed field it selects.

It also covers more than it has to in two cases. A field [moved to another
category](/personal-data/changing-the-declaration/#changing-a-category) can leave an event with a value
in force and one a forgetting kept in the same category. What a projection makes while it handles that
event of a value it read in force, as `` `Lives at ${row.address}` ``, or copies to that category from
another, is restricted as the kept one is, since nothing tells which of the two it comes from. Written
back as it was read, the value stays in force.

The other is a person who is back and gives the value a forgetting kept, in an event's field of one
category, to a projection or a process that reads it in another. Only a field of the same category
[gives it again](/personal-data/read-models/#written-back-by-a-projection), so there it stays
restricted, and goes when the retention of the kept one ends. A different value is in force. A field no
longer marked personal gives nothing again either. Nor does, in a read model, one left in the category
its column moved from: a rebuild fills the rows under the new category, and nothing in them tells the old
one. The state of a process, which no rebuild fills, keeps the category each value was kept in, and there
a field of either gives it again.

And it covers less than it might in two others. One is a copy in another category: a projection or a
process that reads a kept value and writes it in a field of another category, at an event that gives the
same text in a field marked personal, writes what the event gives. Nothing tells which of the two it
wrote, and leaving it out could lose what the person has just given.

The other is a command. One that a policy, a process or the app dispatches on a
[basis](/personal-data/restricting/#processing-restricted-data-anyway) may record again a value a
forgetting kept. The event is the app's own act: nothing tells that value from one the person has
just given, so it is in force, with a retention of its own, and the event says the basis in
`metadata.restrictionBasis`. Record only what that basis needs.

## What it does get

| What | Where it is explained |
| --- | --- |
| A read model rebuilt without taking it offline | [Rebuilding](/guides/rebuilding/) |
| Dead letters with a way out | [Dead letters](/guides/dead-letters/) |
| Events whose payload changed | [Upcasters](/guides/changing-events/) |
| Snapshots whose validity the runtime checks itself | [Long streams](/concepts/long-streams/#snapshots) |
| Migrations run before a deploy | [`bounda migrate`](/reference/cli/database/#bounda-migrate) |
| The status of the background work | [`bounda status`](/reference/cli/operations/#bounda-status) |
| OpenTelemetry | [Observability](/reference/observability/) |
| A dispatcher that reacts in milliseconds on PostgreSQL | [Tuning](/guides/deployment/#tuning) |
| A person forgotten without deleting an event | [Personal data](/personal-data/) |
| Each category of their data with its basis and retention, and what an exemption from erasure keeps kept | [Categories](/personal-data/categories/) |
| Persons forgotten after a retention or when a purpose ends | [Retention](/personal-data/retention/) |
| Their objections to direct marketing and research honoured | [After an objection](/personal-data/forgetting/#after-an-objection) |
| Their data exported, read models included | [Exporting](/personal-data/exporting/) |
| A wrong value corrected so that it is read nowhere | [Correcting](/personal-data/correcting/) |
| Their processing restricted without losing a reaction | [Restricting](/personal-data/restricting/) |
| A record of who opened their data | [The access log](/personal-data/access-log/) |
| Read model fields sealed at rest, with blind indexes to look them up | [Sealed at rest](/personal-data/read-models/#sealed-at-rest) |
| What was written before a field was marked, sealed in place | [Marking a field later](/personal-data/marking-later/) |
| Keys wrapped under the tenant's key and a master key, kept out of the database and out of JavaScript memory | [Keys](/personal-data/keys/) |
| A whole tenant handed back to its controller | [Handing back a tenant](/personal-data/handing-back-a-tenant/) |
| A whole tenant forgotten in every copy, by destroying its key | [Forgetting a tenant](/personal-data/forgetting-a-tenant/) |
| Forgettings applied again when a backup is restored | [The forget ledger](/personal-data/forget-ledger/) |
| A restore found, whether under the running app or while it was stopped | [Restores](/personal-data/restores/) |
