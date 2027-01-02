---
title: Releasing a change
description: Migrate the store's tables and roll out a change to events while the previous version still runs.
---

A release can change three things the database already holds: Bounda's own tables, your read models'
tables and the events. The first two follow the code on their own; a change to events takes a little
care while the previous version still runs.

## Schema

There are no migration files to write or run. Bounda versions its own tables
([what an adapter creates](/adapters/tables/#what-an-adapter-creates)) and brings them forward when the
app starts, before it serves anything, or before the deploy with
[`bounda migrate`](/reference/cli/database/#bounda-migrate):

- A database at the version the installed Bounda expects costs one read, and no lock.
- A new database, or one that holds none of a set of tables yet, gets those tables as the latest
  version shapes them, all of them in one transaction whose statements go to the database
  together, recorded at that version. A first start against a remote database, a libSQL server
  such as Turso or a PostgreSQL server, takes a handful of round trips, however many migrations
  the tables went through.
- One that is behind is migrated in place, each set of tables in one transaction that applies
  every migration it lacks and records their versions as it commits, under the database's lock:
  an advisory lock on the schema on PostgreSQL, the write transaction on SQLite and libSQL, the
  object itself in a Durable Object. Its statements go to the database together, up to each point
  where a migration reads what is there, so a remote database takes a round trip for each read a
  migration makes, and PostgreSQL one more for each statement with parameters, rather than one per
  statement. Instances that start together migrate it once; the others wait for the lock and find
  the work done. A migration that fails leaves its set of tables at the
  version it was at, nothing of it half-applied, and the sets before it migrated; the next start
  tries again.
- One that a newer version of Bounda migrated is refused, untouched, with
  [`STORAGE_SCHEMA_TOO_NEW`](/reference/errors/#storage_schema_too_new). Bounda never takes a schema back: to go
  back to an older version after an upgrade, restore a backup taken before it, so take one before
  you upgrade.
- One created before the tables were versioned, by Bounda 0.2.0 or later, is taken in with
  everything it holds: the columns its tables lack are added and filled with what they would have
  held. Tables from before 0.2.0 are refused, as 0.2.0 already asked for them to be created again.

Whatever the version of its tables, personal values that Bounda 0.7 or earlier sealed no longer
open: an app that holds some starts from a new database, with a new tenant key store.

Stop every instance of the previous version before the first one of the new version starts:
instances already running never read the version again, and their code was written for the tables
before the migration, so a rolling deploy across a release that migrates would have them write rows
the new code misreads. One of them that starts after the migration is refused. `bounda status`,
which migrates nothing, says which tables are behind and at which version, and stops there; `bounda migrate` runs the migrations of every database the configuration names, as
a step of its own, so a large migration happens while nothing waits on it, and the new instances
start on tables already migrated:

```sh
bounda status            # refused: the "storage" tables are in version 1, and this version reads them in version 2
# stop the previous version
bounda migrate
# start the new one
```

Each table prefix keeps its own versions, and each Durable Object, so each tenant, migrates its tables the first time
it starts on the new code. A [forget ledger](/personal-data/forget-ledger/) in another database is
migrated there the first time the app uses it.

Read model tables are not versioned: they follow their view. A view that gains a field gains a
column, or an index for a field newly `unique()` or `index()`; one that loses a field, changes its
type, moves its primary key or drops `unique()` needs a [rebuild](/guides/rebuilding/)
([evolving a read model](/adapters/#evolving-a-read-model)).

## Deploying a change to events

A deploy that adds an upcaster, a new event type or a new version of Bounda's own events can roll
across instances while they run, unlike one that migrates the tables: the store's catalogue of
event types tells each instance which events it can read
([what the runtime checks](/guides/changing-events/#what-the-runtime-checks)).

- An instance of the previous code that meets an event the new code wrote never reads it in a
  shape it does not know. A command that meets it fails with
  [`SCHEMA_AHEAD`](/reference/errors/#schema_ahead), which the hosts answer with a 503, so a load
  balancer sends it again elsewhere; reactions and scheduled work try again every
  `dispatcher.backoff.baseDelay`, spending none of their attempts; a projection stops before the event, and its lag in `bounda status` and
  `app.status()` grows until an instance of the new code projects it.
- An instance of the previous code that starts once the store holds such an event is refused,
  with a `ConfigurationError` naming each kind it cannot read.
- A deploy that [renames an event type](/guides/renaming-events/#renaming-an-event-type) rolls
  the same way: an instance of the previous code meets an event written under the new name as one
  of a type newer code wrote, `SCHEMA_AHEAD`, since it cannot know the type was renamed. Its
  restart is refused once an instance of the new code has started, which records the rename,
  whether or not it wrote anything, and so after a deploy that retires or merges a type
  ([what a start refuses](/guides/what-a-start-refuses/)); one that reorders a
  `formerly` or renames an event back leaves it be, and so does one that only adds an event, until
  the store holds one of it. The new code reads what
  instances of the previous code still write under the old name, and a backup from before the
  rename restores as it is.
- A deploy that renames a command or adds an upcaster to one rolls the same way
  ([scheduled commands](/guides/stored-state/#scheduled-commands)): an instance of the previous
  code leaves waiting in the scheduler a command the new code scheduled in a newer version, under
  the new name or under a name the store recorded after it started, spending none of its attempts,
  rejects a retry of its dead letter with `SCHEMA_AHEAD`, and is refused at its restart once an
  instance of the new code that renamed a command has started. A command whose payload changed
  with no upcaster is read by each code with its own schema, and what that refuses ends in a dead
  letter with `VALIDATION_FAILED`.
- A deploy that [renames or retires an aggregate or a process](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process)
  rolls the same way: the previous code and the new one write the same streams while both run, and
  the previous code's restart is refused once an instance of the new code has started.
- A deploy that renames or deletes a read model rolls while the previous code reads the old table. The
  table is dropped by the first forgetting or correction it misses, once the previous code has been gone for
  an hour ([a read model renamed or
  deleted](/personal-data/read-models/#a-read-model-renamed-or-deleted)).
- A deploy that marks a column of a read model personal, which held values, rolls too, but the new
  code refuses that read model with [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring)
  until it has rebuilt it, and rebuilds it again for what the previous code projects meanwhile
  ([a column marked later](/personal-data/read-models/#a-column-marked-later)).
- A deploy that adds a personal-data category rolls the same way: an instance of the previous code
  never forgets keys the new code gave in it, refusing a forget with `SCHEMA_AHEAD` and holding
  its reactions and retention until the new code runs
  ([changing a category](/personal-data/changing-the-declaration/#changing-a-category)).
- A deploy whose declaration keeps personal data for less destroys nothing more than the one before
  it. Once it runs on every instance, [accept it](/personal-data/changing-the-declaration/)
  with `bounda personal-data changes --apply`.
- A deploy that [retires an event type](/guides/retiring-events/#retiring-an-event-type) comes
  after one that ran with its module: every start records what each type marks personal, and a
  retired type's values are sealed by those marks, so a start that finds none recorded is refused.
  Deploy the code that still has the module, start it once on every tenant that holds the type,
  then retire it. A personal-data category is [retired](/personal-data/changing-the-declaration/#retiring-a-category)
  rather than deleted, in any deploy.
- A [redaction](/personal-data/correcting/) made during the deploy keeps
  the old values until the read models of every release whose worker an instance still runs have
  passed it, so a read model only the new code has, which derives from a type both read, is rebuilt
  before they go. A release no instance has run the worker of for as long as a lease is not waited
  for; its instances rebuild such a read model before they serve it.
- Roll forward, never back: once the new code wrote an event, only code that reads it can serve;
  code brought back also rebuilds, before it serves them, each of its read models a redaction made
  meanwhile may have left holding the old value. To take the change back, deploy code that still
  reads the events, with the upcaster or the type kept, rather than the code before it.

### Upgrading to 0.6.0

0.6.0 migrates the storage tables, so stop every instance of the previous version first, as for
any release that migrates ([schema](#schema)). The migration adds `bounda_event_marks`, says in
`bounda_event_types` which kinds of event opened a stream, from each event at version 1 of its
stream and each first one there the runtime did not write after only its own, and names in each
process's dead letter the instance it failed in, from the `ProcessFailed` that names the letter.
It adds `bounda_lineage_names` empty: the first start records every event's names as its code
declares them, each lineage under the identity it had, the first name of its `formerly`, so no
remembered answer is erased and no walk runs again. An aggregate's or a process's lineage goes
under the name the store holds its streams under, and a start refuses one whose streams it holds
under two of its names ([renaming an aggregate](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process)).
Then, before the first deploy that retires anything:

- **Start once with every module.** Since a retired type is sealed by the marks a start recorded,
  deploy 0.6.0 with every event module the store holds events of, start it on every tenant that is
  not frozen, and retire types in a later deploy.
- **A type whose module is gone.** A store holding events of a type of one of the app's
  aggregates that no module names refuses the start, naming it. Put its module back for that first
  deploy, then retire it.
- **A category dropped from `bounda.personal-data.ts`.** Before 0.6.0 the worker destroyed the keys
  of a category the file no longer declared; now a store that recorded it, by a key given in it or a
  write that [names it](/personal-data/changing-the-declaration/#changing-a-category), refuses the start, naming it.
  The migration records every category the restrictions and their lifts, forgettings, redactions,
  disclosures and recipient declarations the store already holds name, so the first start after
  upgrading may refuse a category dropped earlier that only those named. Declare it again, its
  whole declaration with `retired: true`.
- **Refused redactions are withdrawn.** 0.6.0 withdraws in the forget ledger a redaction its
  transaction refused once the ledger held its intention ([correcting a person's
  data](/personal-data/correcting/)). Code before 0.6.0 does not read the
  withdrawal: an instance of it that reads the ledger after 0.6.0 wrote one, as one started on a
  backup taken before the upgrade does, applies that intention when its reconciliation or
  `bounda forget-ledger apply` reads it, as it always did, and the withdrawal as a redaction of
  nothing.
- **Redactions that did nothing.** A redaction of a field the event does not hold, holds in the
  clear unmarked or holds sealed for another person resolved without sealing anything; it is now
  refused with `ValidationError` ([correcting a person's
  data](/personal-data/correcting/)).
- **A start writes.** Every start records the marks of its event types the first time it meets
  them, and one that marks personal data takes the backfill's lease, on a tenant open to writes.
- **`on` is read.** `bounda generate` reads the `on` of a policy or a projection, and refuses one
  that is not written as a string literal or an array of them: write the event types out, `export
  const on = ["OrderPaid", "OrderCancelled"]`. It types the handler with each event it names, so a
  projection that exports `on` is no longer typed by its file name, and refuses an `on` that names
  no event, one twice, or one its aggregate does not have or retired, as the start does. The
  start refuses a module whose `on`, `formerly` or `merged` is not what the generator read, so
  run `bounda generate` before it.
- **An adapter of your own** implements what [0.6.0 adds](/adapters/your-own/) to
  the stores, `StorageTransaction.checkpointStore` among them.
