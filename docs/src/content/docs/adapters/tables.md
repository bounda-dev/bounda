---
title: The tables an adapter creates
description: Every table Bounda keeps in your database, what it holds and when a row goes.
---

An adapter creates Bounda's tables in your database on first use. You need this page when you look inside
the database and want to know what a table holds.

Every name starts with `bounda_`, or with the `tablePrefix` the adapter's options give. On every start the
adapter brings the tables up to the version the installed Bounda expects
([schema](/guides/releasing/#schema)).

## What an adapter creates

| Table | Holds |
| --- | --- |
| `bounda_events` | Every event |
| `bounda_event_types` | Each kind of event the store holds, by type and schema version |
| `bounda_event_marks` | Each set of personal marks an event type had |
| `bounda_lineage_names` | Every name an event, a command, an aggregate or a process has had |
| `bounda_checkpoints` | How far each subscriber has read, and where the background jobs stand |
| `bounda_inbox` | Which handler already completed for which event, so a retry does not run it again |
| `bounda_scheduled_commands` | Scheduled commands, process deadlines and timeouts, and delayed policy runs |
| `bounda_dead_letters` | Handler runs that gave up |
| `bounda_idempotency_keys` | What a command dispatched with an `idempotencyKey` answered |
| `bounda_personal_keys` | Each person's keys, which their personal fields are encrypted with |
| `bounda_index_keys` | The database's own key |
| `bounda_superseded_keys` | Each person's key a reseal replaced |
| `bounda_personal_categories` | Each category a key was ever given |
| `bounda_accepted_declaration` | The personal data declaration the database accepted |
| `bounda_tenancy` | The tenant the database belongs to |
| `bounda_tenant_fence` | Whether the tenant is frozen or forgotten |
| `bounda_persons` | One row per person the runtime knows something about |
| `bounda_restrictions` | Each restriction of processing a person asked for |
| `bounda_restricted_persons` | Who is restricted, as the queries filter by it |
| `bounda_restricted_positions` | The last event of each person written into that copy |
| `bounda_disclosures` | Which recipient each person's data went to |
| `bounda_recipients` | Each port the app declared sends personal data |
| `bounda_forgotten_recipients` | How many persons forgettings took off each recipient |
| `bounda_snapshots` | The last snapshot of each stream that takes them |
| `bounda_person_rows` | On SQLite, libSQL and a Durable Object: which rows of other tables name which person |
| `bounda_subscriber_failures` | The last failure of each subscriber |
| `bounda_migrations` | The version of each set of tables |
| `bounda_forget_ledger` | Every tenant's entries, in a database that keeps a forget ledger |
| `bounda_forget_ledger_marks` | Beside the ledger: the marks that tell a restore |
| `bounda_forget_ledger_fence` | Beside the ledger: each tenant's fence |
| `bounda_forget_ledger_landing` | Beside the ledger: where it took each tenant's last write |
| `bounda_tenant_keys` | Each tenant's key, in a database that keeps a tenant key store |

Your read models get a table each too: see
[the tables of your read models](#the-tables-of-your-read-models).

## Events

### `bounda_events`

Each event is a row with its stream version, a global position and the person it names, if any.
[`exportPersonalData`](/personal-data/exporting/) reads by that person.

### `bounda_event_types`

One row per aggregate type, event type and schema version, which also says whether an event of that kind
opened a stream. Every append records it in its own transaction, and a start
[checks it against the code](/guides/changing-events/#what-the-runtime-checks).

### `bounda_event_marks`

Each set of [personal marks](/personal-data/) an event type had. A row is written once and never removed, so
a type's marks outlive its module. It holds:

- the aggregate type, the event type and a fingerprint of the marks;
- when the set was first recorded, and in which order;
- `holds`: the top-level fields of the schemas the set was seen with. A start on a schema that holds more
  widens it;
- `sealed_through`: the position through which the backfill last sealed every value under the set, while no
  instance on other marks ran. Only the set of the type that did so last keeps it.

### `bounda_lineage_names`

An event, a command, an aggregate and a process keep their identity when you rename them. This table has every
name of every lineage, and a name is never removed. Each row has the name, its kind, the identity of its
lineage and its role in it:

| Role | The name is |
| --- | --- |
| `current` | the one in use |
| `former` | listed in `formerly` |
| `merged` | listed in `merged` |
| `retired` | retired |

A name is unique in a scope, which depends on its kind:

| Kind | Scope |
| --- | --- |
| `event`, `process` | The identity of its aggregate |
| `aggregate` | None |
| `command` | None, since a command's name is unique across the app |

- A start records what changed once its checks passed. It
  [refuses](/guides/what-a-start-refuses/) code that gives a recorded name to another lineage.
- Every other table keeps a stream, its snapshot, its kinds of event and their marks under the identity of
  its aggregate's or process's lineage:
  [the name its streams were first stored under](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process).

## Subscribers, retries and snapshots

### `bounda_checkpoints`

How far each projection, the policy runner, the process runner, the retention and the
[forget ledger](/personal-data/forget-ledger/)'s copy have read. The runtime keeps the progress of its
background work here too:

| For | What |
| --- | --- |
| Read models | Which tables were opened, where a paused rebuild stands, and where the stream stood when each table started to fill |
| A read model in a database of its own | In that database, the event each of its checkpoints stands at; in the storage's, how far it reached |
| [Redactions](/personal-data/correcting/) | Those whose old values were removed, by event type |
| The forget ledger | The time of the last entry the database applied, when the last reconciliation ran, and the wait of one that failed |
| The [key rotation](/personal-data/rotating-keys/#rotating-the-tenants-key) | When it was last found complete |
| The [background jobs](/guides/deployment/#more-than-one-instance) | Their leases |
| A [restore](/personal-data/restores/) | The counters that tell it |

### `bounda_scheduled_commands`

Each row has when it was scheduled and the schema version of its payload.

### `bounda_dead_letters`

Each row has the error, the attempt count and the persons the work names, and more for some work:

- for a process, the instance it failed in;
- for a scheduled command, the schema version of its payload and when it was scheduled.

A row is removed once it was retried or discarded longer ago than
[`runtime.deadLetters.retention`](/reference/configuration/runtime/#deadlettersretention).

### `bounda_idempotency_keys`

The answer is sealed, with the `idempotencyKey` itself, under the keys of the persons it names, or under the
database's key when it names nobody. The row is filed under an HMAC of the key until it expires. An answer
erased with a person's data leaves that HMAC alone.

### `bounda_subscriber_failures`

Each row says whether the subscriber got past the failure. Its text is encrypted under the person the event
names ([error text](/reference/observability/#error-text)). The row is removed once
[`runtime.subscriberFailures.retention`](/reference/configuration/runtime/#subscriberfailuresretention) has
passed since the failure.

### `bounda_snapshots`

One row per stream of an aggregate that takes [snapshots](/concepts/long-streams/#snapshots): its state,
sealed under the database's key, with the fingerprint it is valid for.

### `bounda_person_rows`

Which rows of the snapshots, the remembered answers, the scheduled commands and the dead letters name which
person, and of which persons a dead letter's error text was read. The database keeps it as those rows change,
so a forgetting and an export find them by index rather than reading every row.

PostgreSQL has no such table. It indexes each row's persons where the row is.

## Keys and the declaration

### `bounda_personal_keys`

One key in force per person and [category](/personal-data/categories/), which their
[personal fields](/personal-data/) of that category are encrypted with. Each row has the key wrapped under the
[tenant's key](/personal-data/keys/), the version of the tenant's key it is wrapped under, its own
fingerprint, and the wait of a rewrap that failed.

`forget` deletes a person's keys, but for one a category with an
[exemption](/personal-data/categories/) keeps. A kept key stays beside the new one, if the person is given
another.

### `bounda_index_keys`

The database's key, wrapped as a person's key is, and its fingerprint. The key does two things:

- it derives the [blind indexes](/personal-data/read-models/#sealed-at-rest) of the database's read models;
- it seals the snapshots, and the remembered answers that name nobody.

### `bounda_superseded_keys`

Each person's key a [reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise) replaced, with
the fingerprint of the key that took its place. A read opens the values sealed under it with it, until the
reseal destroys it. Its fingerprint stays, so a [restored copy](/guides/after-a-restore/#what-is-guaranteed) still
forgets whoever a forgetting since named.

### `bounda_personal_categories`

Each [category](/personal-data/categories/) a key was ever given, which every new key records in its own
transaction. A start reads them to tell a category the app stopped declaring from one only
[newer code](/guides/releasing/#deploying-a-change-to-events) declares.

### `bounda_accepted_declaration`

What the database [accepted](/personal-data/changing-the-declaration/) of the personal data declaration: how
long each category is kept, which forgettings it outlives and since when, and the laws the database
accepted, each with when it first did. A law the code declares that still waits is not among them,
and one the code no longer declares stays. So a declaration that keeps less destroys nothing until an
operator accepts it.

## The tenant

### `bounda_tenancy`

The [tenant](/personal-data/keys/#a-database-serves-one-tenant) the database belongs to, the random id
its tenant's key names it by, empty while the app has no keys, when it was bound, and when the tenant was [forgotten](/personal-data/forgetting-a-tenant/).

### `bounda_tenant_fence`

The database's [fence](/personal-data/freezing-a-tenant/): whether its tenant is frozen or forgotten, and
since when. Every write checks it in its own transaction. The row also has the token of the set that wrote
it, which a freeze or an unfreeze compares.

There is no row while the database is open and no freeze or unfreeze set it.

## Persons and restrictions

### `bounda_persons`

One row per person, with:

- since when their oldest [restriction](/personal-data/restricting/) holds, `NULL` while none does;
- with a [retention](/personal-data/retention/), when they were last active and last forgotten, the position
  of the last event recorded for them, and the wait of a forget the retention could not do.

### `bounda_restrictions`

Each row has the person, the ground of the restriction, the category it covers, empty for the person as a
whole, since when, and the id of the event of the change that made it. So two changes that restrict a category
keep a row each. Every command, append and retention sweep reads it.

### `bounda_restricted_persons`

The read side's copy of who is restricted, on which ground and in which category, which every query filters
by. The runtime writes it from the stream, in every database that holds a read model with a field marked
`.person()`.

### `bounda_restricted_positions`

Beside that copy: the position of the last event of each person written into it. Reading the stream again then
never takes a later change back.

## Recipients

### `bounda_disclosures`

Which [recipient](/personal-data/recipients/) each person's data of each category went to, with when each was
first and last recorded. It is recorded once under:

- each implementation the data went through;
- each identity the recipient had;
- what each law said of it then, the
  [transfer it rested on](/personal-data/recipients-over-time/#what-a-disclosure-keeps) included.

A forgetting removes the rows of what it erases.

### `bounda_recipients`

Each port the app declared sends personal data, once under each implementation the configuration chose, with:

- its categories;
- up to which position of the stream its recipient is presumed to hold data recorded before;
- how far it was told of that.

### `bounda_forgotten_recipients`

What a [tenant's export](/personal-data/handing-back-a-tenant/) hands back of forgotten persons' recipients:
how many persons forgettings took off each, with no person and no time. It counts them by:

- the implementation, the identity and what each law said of it;
- whether the data was disclosed or presumed;
- the category.

## Versions

### `bounda_migrations`

Bounda versions four sets of tables: `storage`, `checkpoints`, `forget-ledger` and `tenant-keys`. There is one
row per migration of a set, with when it ran, or when the tables were created at that version. A forget
ledger, a tenant key store or read models in a database of their own keep theirs there.

## The forget ledger and the tenant key store

The adapter creates these only in a database that keeps a [forget ledger](/personal-data/forget-ledger/), the
first four, or a [tenant key store](/personal-data/keys/#the-tenant-key-store), the last.

### `bounda_forget_ledger`

Every tenant's entries. Each is a forgetting, a change of a person's restrictions, a redaction or a
disclosure, with:

- its time and its reason;
- whether its commit was copied yet;
- where the database stood when it was written;
- where the ledger took it, which the reconciliation reads it by.

### `bounda_forget_ledger_marks`

Each mark the runtime raises in the ledger, by tenant: every value, with each time it was raised. The marks
tell:

- a [restore](/personal-data/forget-ledger/#what-the-runtime-does-with-it) of the database the app did not see;
- two restores counted with one number apart;
- a copy, which [personal data declaration](/personal-data/changing-the-declaration/) was accepted since;
- a copy too, which [recipients](/personal-data/recipients-over-time/#who-is-presumed-after-a-restore) were
  declared since, and who of them is presumed to hold data.

### `bounda_forget_ledger_fence`

Each tenant's [fence](/personal-data/freezing-a-tenant/), as [`bounda_tenant_fence`](#bounda_tenant_fence)
holds the database's.

### `bounda_forget_ledger_landing`

Where the ledger took each tenant's last write. The next one lands past it.

### `bounda_tenant_keys`

Each tenant's record: every version of its key, wrapped under the master key, with what tells the database it
belongs to.

## The tables of your read models

Each read model has one table, named after it in snake_case behind `rm_`. So no read model can take one of the
names above. `orderSummary` gets these:

| Table | When it exists |
| --- | --- |
| `bounda_rm_order_summary` | Always |
| `bounda_rm_order_summary__rebuild` | While the read model is being [rebuilt](/guides/rebuilding/) |
| `bounda_rm_order_summary__retired` | For an instant, as the rebuilt table takes its place |

Its columns come from the `fields` of the view, also in snake_case. A field marked `.personal()` has more than
one:

| Column | What it is |
| --- | --- |
| `<column>` | The value, [sealed](/personal-data/read-models/#sealed-at-rest) as text, unless the field keeps it [in the clear](/personal-data/read-models/#in-the-clear) |
| `<column>__key` | Beside every personal column: the fingerprint of the key the value was written under |
| `<column>__from` | Beside every personal column: whom else the value was [copied from](/personal-data/read-models/#copied-from-another-person), or the row's person when it was [of another category](/personal-data/read-models/#copied-from-another-category), and the fingerprint of the key there. Empty for a value of the row's person in the column's category alone |
| `<column>__index` | Beside a sealed one with a blind index: that index |

[Evolving a read model](/adapters/#evolving-a-read-model) says which changes to a view change its table in
place.

## Searching them in a test

Every adapter reads all of these tables back with `inspect()`, each row as stored, for
[`expectForgotten`](/personal-data/testing/) to search. An adapter of your own proves it with
`inspectionContract` from `@bounda-dev/core/adapter/testing`.
