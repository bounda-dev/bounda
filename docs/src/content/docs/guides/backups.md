---
title: Backups and restores
description: What to set up before you need a backup, how to take one, and how to restore it on each engine.
---

A backup is a copy of the database at one moment, and restoring it takes every table back to that
moment. That includes the keys of the persons forgotten since, whose data would open again. With a
[forget ledger](/personal-data/forget-ledger/), a record kept outside the database, Bounda forgets
them again, and restricts or lifts again whoever was restricted or lifted since.

On SQLite one command puts a copy back, with the app running or not:

```bash
bounda restore /backups/app.db
```

This page is what an operator does. [After a restore](/guides/after-a-restore/) is what the runtime
then does and guarantees.

## Before you need one

- **Keep the forget ledger apart.** An app that declares personal data requires a [forget
  ledger](/personal-data/forget-ledger/). Give it a store the restore does not touch, and set its
  [`keepFor`](/personal-data/ledger-upkeep/#keeping-the-ledger-short) longer than your oldest
  backup.
- **Keep the [tenant key store](/personal-data/keys/#the-tenant-key-store) apart**, and back it up
  apart. A restore of the database never touches it, which is what lets a [forgotten
  tenant](/personal-data/forgetting-a-tenant/) stay forgotten in every copy.
- **Never restore a backup of the tenant key store taken before a tenant's forgetting.** The
  tenant's key comes back with it, and the forget ledger no longer holds the tenant's entries once
  its recipients were told.
- **Keep the keys a backup needs for as long as the backup**: every version of the tenant's key its
  keys are wrapped under, and every [master
  key](/personal-data/rotating-keys/#rotating-the-master-key) a backup of the tenant key store was
  taken under. Retire an older version of the tenant's key only once the backups that need it have
  expired, or they open nothing personal.
- **After a [reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise)**, the backups
  taken before it hold the keys that leaked. Keep the versions they need only as long as you may
  restore one, and reseal again after restoring it.
- **Back up read models in [another database](/reference/configuration/)** on the same schedule as
  the storage. Restoring them from another moment than the stream is
  [safe](/guides/after-a-restore/#read-models-in-another-database), but a read model that has to be
  projected again serves nothing until it is.

## Taking a backup

Take it with the app running, with the engine's own tools. They copy a consistent snapshot while the
app writes.

| Engine | How |
| --- | --- |
| SQLite | `VACUUM INTO '/backups/app.db'`, or the `.backup` command of the `sqlite3` shell |
| PostgreSQL | `pg_dump --format custom`, of the schema the adapter uses, or the provider's point-in-time recovery |
| Durable Object | Nothing to do: Cloudflare keeps 30 days of point-in-time history of every object's storage |

The `sqlite3` shell cannot open a file [encrypted under its tenant's
keys](/personal-data/keys/#encrypted-database-files). Copy that file as it is, together
with its `-wal`, in one snapshot of the volume or with the app stopped. Copied one after the other while
the app writes, the two may not match.

## Trying a backup beside production

To rehearse a restore, or to test with real data, you start a second app on a copy of the database.
**Give that app a forget ledger of its own: a copy of production's, in another store.** The copied
ledger still holds who was forgotten since the backup, so the second app forgets them again as it
starts. What it forgets from then on stays there.

If both apps use one ledger, neither can tell which of them wrote an entry, so production applies
what the rehearsal forgot:

| The rehearsal forgets a person whose data production holds | What production does |
| --- | --- |
| in a field production marks as personal | Forgets them too, as it would after a restore |
| in a field production [marks later](/personal-data/marking-later/), and the app wrote nothing there in between | Forgets them once it marks the field |
| in a field production marks later, and the app did write there in between | Keeps what the field held |

The ledger works the other way round as well: the rehearsal applies what production forgets.

A [category change](/personal-data/changing-the-declaration/) crosses over too. The rehearsal takes one
unasked when it holds nobody's data in that category. If production still holds some and is waiting
for you to accept, it takes the change as accepted when it next starts, and may destroy that data.

## Restoring

| Engine | With the app stopped | With the app running |
| --- | --- | --- |
| SQLite | [`bounda restore`](#sqlite), or copy the file | [`bounda restore`](#sqlite) |
| PostgreSQL | [`pg_restore`](#postgresql), or a point-in-time restore | [`pg_restore`, in one transaction](#postgresql) |
| Durable Object | [A bookmark](#durable-object) | The same, which restarts the object |

**When the copy is older than the ledger's `keepFor`**, save who was forgotten since before you
restore, while the old database can still be read, and forget them again after ([forgetting again by
hand](/personal-data/ledger-upkeep/#forgetting-again-by-hand)).

**When the app declares no personal data**, it has no ledger, and nothing outside the database says
it went back. Run [`bounda restored`](/reference/cli/database/#bounda-restored) after restoring, so
its background jobs start over from the copy. `bounda restore` needs no `bounda restored` after it.

### The code to start on

**Start the copy on the code its database was running, and deploy anything newer once it caught
up.** [`bounda status`](/reference/cli/operations/#bounda-status) says so in the line `personal data
backfill`: it ends in `caught up`. Give the copy's worker a few minutes before you look: just after
the start, the line may still say what the backup held.

A copy takes some time to move its values to the [category](/personal-data/changing-the-declaration/)
its database had moved them to. If newer code marks one of those fields in yet another category
before that, the copy judges the value by where the copy has it. It may then destroy a value the
database held, or keep it for the days of another category.

A field an [upcast](/guides/changing-events/) renamed or split since the backup, or that you
[marked personal](/personal-data/marking-later/) since, is followed too, but not through every
change. Before you restore, copy the database you are about to replace, if it can still be read. Then
check what the restored one holds, before you put it in production, above all of:

- two fields one joined or whose names it swapped, or a field it gave the name another had;
- a field it split in two that you keep for different times;
- a field it split in two, when one of the two was then renamed or moved to another category;
- a field you marked personal since, when you then moved or renamed it, retired its event, or kept its
  category for less;
- a field that left a category you have declared since to keep longer;
- an event whose fields changed more than once since the backup, or while another change of the same
  event waited for you to [accept it](/personal-data/changing-the-declaration/).

The copy may still hold there what its database had destroyed, or lack what it kept.

- **What should be gone** goes with [`redact`](/personal-data/correcting/), which takes that field of
  that event alone. [`forget`](/personal-data/forgetting/) takes everything of the person in the
  category.
- **What the copy lacks** is only in the database it replaced. Bounda does not bring it over: write it
  again with a command of your app. To read the old one with an app, give that app [a forget ledger of
  its own](#trying-a-backup-beside-production).

### SQLite

Run `bounda restore` with the copy, from the project's root, with the app running or not. It puts
every table, index and trigger of the copy back in one write transaction, through libSQL, the app's
own engine. The app sees the database as it was or as the copy has it, never half restored.

- **The copy** is opened under the tenant's keys when the file is encrypted.
- **Bounda's tables** are brought to the versions the database held.
- **The restore is counted** in the same transaction. Every instance finds it, running or started
  after, with a forget ledger or without one.
- **A statement of the app** that waits for the transaction past the busy timeout fails, as one that
  met any other lock does.
- **The database keeps its own [fence](/personal-data/freezing-a-tenant/)**, whatever the copy's. A
  forgotten tenant stays forgotten.

It refuses, and changes nothing, for:

- a copy of another tenant's database;
- a copy a newer version of Bounda migrated;
- a frozen tenant, with `TenantFrozenError`, until it is unfrozen: a restore is a write that the
  export it is frozen for would not see.

In code, `adapter.restore({ copy })` does the same. [The command's
reference](/reference/cli/database/#bounda-restore) has its flags and exit codes.

**By copying the file.** Stop the app, copy the backup to the database's path, or next to it and
point `path` at it, and start the app. On Windows a libSQL file can stay locked after the adapter
closes, until the process exits. Replace it only once the app's process has stopped, or run
`bounda restore`.

### PostgreSQL

1. Stop the app.
2. Put the copy back with `pg_restore`, or make a point-in-time restore to another server and point
   `url` at it.
3. Start the app.

Under a running app, restore in place, in one transaction:

```bash
pg_restore --clean --if-exists --single-transaction --schema <schema> --dbname <database> /backups/app.dump
```

**It leaves the tables the copy does not hold**, since `--clean` drops only those it does.

- **A read model added since the copy** is emptied and projected again from the restored events: at
  the next start, or once the running app finds the restore. In an app that declares no personal
  data, run [`bounda restored`](/reference/cli/database/#bounda-restored) for that.
- **The table of a read model your code does not declare**, and the `__rebuild` table of a rebuild
  that was under way, stay as they were, and no forgetting reaches them. Drop them by hand, or
  restore into a new database and point `url` at it, which holds only what the copy does.

**It brings back the copy's fence** with the rest. Restore a frozen tenant only once it is unfrozen,
and freeze it again after if you need it frozen
([limitations](/reference/limitations/#a-restore-by-hand-under-a-frozen-or-forgotten-tenant)).

### Durable Object

Restore the storage from inside the object:

1. Take a bookmark of the moment with `getBookmarkForTime`.
2. Pass it to `ctx.storage.onNextSessionRestoreBookmark(bookmark)`.
3. Call `ctx.abort()`. The object restarts on the restored storage, so there is no running app to
   restore under.

Restore the tenant's object, never its [keeper](/adapters/cloudflare/keys/#tenant-keys), which holds the
tenant's key and the ledger a restore is reconciled with.

## What the app does then

**Started on the copy**, the app finds the restore before it serves anything, by the forget ledger's
mark. It reads the ledger, and every store the configuration names among
[`formerForgetLedgers`](/personal-data/moving-the-ledger/). It forgets again whoever the copy
brought back, and the read models hear of it before the start resolves.

- The start waits for the reconciliation however long it takes.
- A ledger it cannot read fails the start with
  [`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#forget_ledger_unreconciled). Start again once
  the ledger is back.

**Already running**, every instance finds the restore on its next pass, before the pass delivers any
event or claims any scheduled command. An instance in the `web` role finds it within five seconds
([how a restore is found](/personal-data/restores/)). It reads the ledger at once, and logs:

```
the database went back to an earlier copy; background jobs start over
```

A read served between the restore and that pass hands out nothing it read from the copy until the
ledger is reconciled with it ([reads after a
restore](/guides/after-a-restore/#reads-after-a-restore)).

## Restoring with the sqlite3 shell

The shell's `.restore` writes the file from another process, in one transaction too. Prefer
`bounda restore`, which also opens a copy encrypted under the tenant's keys.

- **The file stays whole.** In our tests, with libSQL writing to it all along, it passed
  `PRAGMA integrity_check` every time.
- **What it broke was libSQL's connection.** A statement that waited for the restore past the busy
  timeout left the connection inside a transaction no other one saw. That went on writing what was
  lost when it closed, and held the file's lock.
- **The adapter opens its connections afresh** after such a wait, so any long write from another
  process leaves the app as it was.
