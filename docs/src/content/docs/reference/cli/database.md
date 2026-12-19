---
title: The database
description: "What you run on the database around a deploy or a backup: migrate it, restore it, encrypt it, take samples of it."
---

## `bounda migrate`

Brings Bounda's tables to this release's version in every database the configuration names, as the
first instance to start would. Run it as a step of the deploy, after stopping the previous version
and before starting the new one ([schema](/guides/releasing/#schema)).

```bash
bounda migrate
```

```
migrated
  storage  storage  3 of 3
  storage  checkpoints  1 of 1
  readModels.reports  checkpoints  1 of 1
```

- It reads only the configuration, never the registry, and starts no app.
- Each database migrates under its own lock, as at a start. Run it twice, or while an instance
  starts, and each migrates once.
- Tables a newer release migrated are refused untouched, with
  [`STORAGE_SCHEMA_TOO_NEW`](/reference/errors/#storage_schema_too_new).
- A SQLite file [encrypted under the tenant's key](/personal-data/keys/#encrypted-database-files)
  opens under the keys of the tenant `--tenant` names, with the master key read from the environment.
  One still in the clear is encrypted first, as a start would. `bounda forgotten` and `bounda
  rebuild` open it the same way.

Takes `--root`, `--config` and `--tenant`, of the
[project flags](/reference/cli/shared/#project-flags).

| Exit code | When |
| --- | --- |
| `0` | Migrated |
| `1` | The command line is wrong |
| `2` | The configuration could not be loaded, or a migration failed |

**On Cloudflare** it exits with `2`, and there is nothing to run: each object migrates its tables the
first time it starts on the new code.

## `bounda restore`

Puts a copy of the storage's SQLite file back in place, with the app running or not.

```bash
bounda restore /backups/app.db
```

**When the copy is older than the ledger's `keepFor`**, run [`bounda
forgotten`](/reference/cli/forget-ledger/#bounda-forgotten) before it, while the old database can still
be read, and [`bounda forget --from`](/reference/cli/forget-ledger/#bounda-forget---from) after it
([forgetting again by hand](/personal-data/ledger-upkeep/#forgetting-again-by-hand)).

```
restored /backups/app.db in place, in one transaction: running instances find the restore at their next pass, and a stopped app when it starts
```

- It runs in one write transaction, through libSQL, the app's own engine. A running app reads the
  database as it was or as the copy has it, never in between.
- Every table, index and trigger becomes the copy's, with Bounda's tables brought to the versions the
  database held.
- The restore is counted in the same transaction, once. Every instance finds it, with a forget
  ledger or without one, so do not run `bounda restored` after it.
- It loads the configuration and the registry, and opens a file encrypted under the tenant's keys, and
  its copy, through them.

It refuses, and changes nothing, when:

- the copy is missing, does not open, or belongs to another tenant;
- a newer version of Bounda migrated the copy;
- the tenant is [frozen](/personal-data/freezing-a-tenant/);
- the storage is on another engine: restore it with the engine's own tools, as
  [Backups and restores](/guides/backups/#restoring) says.

Takes the [project flags](/reference/cli/shared/#project-flags).

| Exit code | When |
| --- | --- |
| `0` | Restored |
| `1` | The command line is wrong |
| `2` | The restore was refused, or the project could not be loaded |

**On Cloudflare** it exits with `2`: [restore inside the object](/guides/backups/#restoring).

## `bounda restored`

Says that the database was restored from a copy while the app was stopped. Run it when nothing else
can tell: in an app without a [forget ledger](/personal-data/forget-ledger/), as one that declares no
personal data is. With a ledger, the ledger's mark tells it at the next start.

```bash
bounda restored
```

```
restore recorded: 1 found so far; the background jobs start over from the copy, without the holds it brought back
```

Before it ends:

- the restore is counted, so every running instance starts its background jobs over;
- the holds of failures the copy brought back are cleared;
- with a ledger, the restore is settled, the ledger reconciled and the read models projected. A
  ledger whose mark it cannot raise fails it, with nothing counted.

**A restore is counted once.** Run again after it failed, it finishes the same declaration, unless
the database was written to since, when it counts another. While the database stands exactly where
handling the last restore left it, as after this command, a start or `bounda restore` counted it, it
counts nothing and says so:

```
nothing counted: the database stands exactly where handling the last restore left it, as when this already ran or a start found that restore; if it was restored from a copy taken right then, run bounda restored --again
```

A copy taken at that very moment is the same database, and the ledger cannot tell it either until the
instances move their counter. If that is the copy you restored, `--again` counts it
([restores](/personal-data/restores/)).

| Flag | What it does |
| --- | --- |
| `--again` | Count the restore though the database stands where handling the last one left it |

Takes the [project flags](/reference/cli/shared/#project-flags).

| Exit code | When |
| --- | --- |
| `0` | Recorded, or nothing to count. Also when how many were found could not be read back, which it says in place of the count |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the restore could not be recorded |

**On Cloudflare** it exits with `2`, and no call from a Worker does this: the object
[restarts on its restored storage](/guides/backups/#restoring).

## `bounda rekey`

Encrypts, under the tenant's key in force, every
[encrypted database file](/personal-data/keys/#encrypted-database-files) still in the clear or under
an earlier key, and prints where each stands. A start leaves a file so while another connection holds
it: run this once the other processes that hold the file have stopped.

```bash
bounda rekey --tenant acme
```

```
database files
  storage  ./data/acme.db  encrypted under the tenant's key in force
```

It reads only the configuration, with the master key from the environment, and starts no app.

Takes `--root`, `--config` and `--tenant`, of the
[project flags](/reference/cli/shared/#project-flags).

| Exit code | When |
| --- | --- |
| `0` | Every file is under the key in force, or the configuration encrypts none |
| `1` | The command line is wrong |
| `2` | Another connection still holds a file, or the project could not be loaded |

**On Cloudflare** it exits with `2`: an object's storage is no file encrypted under the tenant's keys.

## `bounda samples capture`

Writes redacted samples of the events, process states and scheduled commands the store holds. Commit
the file and check it with `checkStoredSamples` from `@bounda-dev/core/testing`, as
[guarding what the store holds](/guides/guarding-the-store/) says.

```bash
bounda samples capture --per-version 3
```

```
captured 14 samples of 6 types into /app/stored-samples.json
```

It keeps one sample of each distinct shape, up to `--per-version` shapes for each type and schema
version. What today's marks make
personal is written as `null`, sealed or not yet sealed by the backfill, and stand-ins replace the ids
of the persons a record names.

| Flag | What it does |
| --- | --- |
| `--output <file>` | The file to write, under the root; `stored-samples.json` by default |
| `--per-version <n>` | Samples of distinct shapes kept per type and schema version: a whole number, 1 or more, `5` by default |

Takes the [project flags](/reference/cli/shared/#project-flags): it captures the store of one
[tenant](/reference/cli/shared/#which-tenant).

| Exit code | When |
| --- | --- |
| `0` | Written |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, the app refused to start, or the store could not be read or the file written |

**On Cloudflare** it exits with `2`: the object captures its own, through `captureStoredSamples`
[from a Worker](/guides/guarding-the-store/#on-cloudflare).
