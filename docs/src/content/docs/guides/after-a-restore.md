---
title: After a restore
description: "What the runtime does once a copy is back: what reads and commands answer meanwhile, and what is guaranteed about the persons forgotten since."
---

Once a [backup is restored](/guides/backups/#restoring), the runtime brings the copy up to what
happened since: whoever was forgotten is forgotten again, and whoever was restricted is restricted
again. Read this page to know what your app answers in the meantime, and what you can count on
after.

| You see | It means | Do |
| --- | --- | --- |
| A read refused with [`RESTORE_UNRECONCILED`](/reference/errors/#restore_unreconciled) | The database went back to a copy, and the [forget ledger](/personal-data/forget-ledger/) was not reconciled with it when the read ran | [Try again](#reads-after-a-restore) |
| A command refused with `RESTORE_UNRECONCILED` | The database went back to a copy, and the ledger cannot be read | Try again once the ledger answers: [the command did nothing](#commands-and-pending-work) |
| A read refused with [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring) | The read model's rows are not from the same moment as the stream, or are from before a column was [marked personal](/personal-data/read-models/#a-column-marked-later) or [from before 0.9.0](#a-copy-from-before-090) | Try again once it [caught up](#read-models-in-another-database) or was rebuilt |
| An email sent twice | [What ran after the copy was taken runs again](#what-runs-again) | Deduplicate at the receiver |

How the runtime finds a restore, and what each job does then, is in [restoring a
backup](/personal-data/restores/).

## Read models in another database

A read model in a [database of its own](/reference/configuration/) is restored apart from the
stream, and can come back from another moment than it. That is safe: it serves nothing until it is
back in step.

| The copy of the read model | What it would show | What the app does |
| --- | --- | --- |
| Is behind the stream, older than the stream's | Rows of persons forgotten or restricted since | Serves nothing of it until it is back where its subscriber had reached |
| Is ahead of the stream, which was restored from an earlier copy | Rows of persons the stream no longer has | Empties it, its database's copy of who is restricted included, and projects it again from the start |
| Is from before a [seal for good](/personal-data/marking-later/) the stream holds | What the seal took away | Refuses it, and rebuilds it again |

- **The first two are found at the start**, before the app serves anything: the start waits for
  those read models to be projected back. While the app runs, they are found on every pass, and
  within five seconds in the `web` role.
- **Until one of those has caught up**, a query of it, or an export, is refused with
  `READ_MODEL_RESTORING`. Try again once it has. A refused export, or a refused query of a read
  model with personal fields, is in the [access log](/personal-data/access-log/) as `refused`,
  having read nothing.
- **The third is found** on every pass of the worker, and by every query or export [once it
  read](#reads-after-a-restore). It is refused until the read model is rebuilt.

## A copy from before 0.9.0

The read models of a copy that 0.8.0 or earlier wrote do not say [whom a value was copied
from](/personal-data/read-models/#rows-from-before-090), so a row could show someone forgotten since.
The app serves nothing of those with personal fields until it has rebuilt them, by itself: a query or
export of one is refused with `READ_MODEL_RESTORING` meanwhile.

A copy taken after 0.9.0 upgraded that database, and before its read models were rebuilt, does not
tell. Run [`bounda rebuild`](/guides/rebuilding/) for each once it is restored.

A copy from before a deploy [marked a column](/personal-data/read-models/#a-column-marked-later) of a
read model personal is found too, and that read model rebuilt, whichever version wrote the copy. When
the read model has a database of its own and only that one goes back, restart the app: its table has the
columns of the code from before, which a running app does not add.

## Reads after a restore

In an app with a [forget ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it),
nothing read from a restored copy is handed out before the ledger is reconciled with it. Every
query, export, and read of the dead letters and of the subscribers' failures checks, after it read,
that:

- the database did not go back meanwhile;
- the read model's database of its own stands where it did;
- the read model's table was filled after every seal for good the stream holds;
- its rows are not from before 0.9.0, nor from before a column was marked personal.

| The read | Is refused with |
| --- | --- |
| Finds a restore, or ran while the instance learnt of one, or while the ledger is not reconciled with one yet | [`RESTORE_UNRECONCILED`](/reference/errors/#restore_unreconciled), the ledger's error as its `cause` when it could not be read |
| Is of a read model whose own database was found behind or emptied while it ran | [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring) |
| Is of a read model whose table lacks a seal, has rows [from before 0.9.0](#a-copy-from-before-090) or from before a column was [marked personal](/personal-data/read-models/#a-column-marked-later), or was replaced by another while it ran | `READ_MODEL_RESTORING` |

**Try again.** A read refused with `RESTORE_UNRECONCILED` runs the reconciliation at once, and the
read models project what it committed again before anything is served. A read under way when the
ledger gets reconciled is still refused once, since it read before. The read after it succeeds.

- **A restore the worker or the watch of a `web` instance finds** is settled by them: the ledger is
  reconciled and read through, and a pass of the read models delivers nothing more. The reads that
  start then are served, without one being refused.
- **[`bounda restored`](/reference/cli/database/#bounda-restored)**, and `app.restored()`, settle
  the restore, reconciled and projected, before they resolve.
- **In the [access log](/personal-data/access-log/)**, a read refused after it read is `failed`.

## Commands and pending work

In an app with a [forget ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it),
nothing read from a restored copy reaches your handlers either, nor the ports they call.

**A command** that concerns a person checks that the database did not go back, after it read its
aggregate and before its handler runs. One answered again under its
[idempotency key](/guides/idempotent-commands/) checks before it gives the answer.

- **When it finds a restore**, it has the ledger reconciled, reads again and goes on. The caller
  notices nothing: whoever was forgotten since is forgotten again before the handler sees them.
- **When the ledger cannot be read**, it is refused with
  [`RESTORE_UNRECONCILED`](/reference/errors/#restore_unreconciled), its handler not run. Each
  command sent again tries the ledger again.
- **A command that touches no personal data** checks nothing and is never refused for it.

**Policies, processes, their deadlines and scheduled commands** check the same before each run.

- **While the ledger is not reconciled** with a restore, none of them starts. Projections go on.
- **When the restore comes in the middle of a pass**, what the pass read already does not run. A
  later pass reads it again.
- **Waiting spends no attempt** and files no dead letter. Once the ledger is back, tried again every
  few seconds, everyone else's work runs, and a forgotten person's runs without their data or not at
  all, as after any forgetting.
- **`deadLetters.retry`** reconciles the ledger first, and is refused with `RESTORE_UNRECONCILED`
  when it cannot.

## What is guaranteed

### For each person

- **Forgotten after the copy: forgotten again.** Their `PersonalDataForgotten` is committed once
  more, under the id, time and reason the ledger recorded before it first committed.
  - No key, snapshot or scheduled command of theirs is left, no remembered answer that opens, and no
    row a projection of `PersonalDataForgotten` removes.
  - Their fields are `null` in the export, in every event and dead letter and in the state of their
    processes. None of their values is in any row of the database.
  - A few changes of a field since the backup, as one split in two, may leave a value of it, or lose
    one that was kept: see [what to check before you serve the
    copy](/guides/backups/#the-code-to-start-on).
  - Their scheduled commands never run, even when they fall due as the copy comes back.
- **Forgotten before the copy: stays forgotten**, once, since the copy holds their forgetting.
- **Forgotten in some categories alone: those go again, and no other.** What an [erasure
  exemption](/personal-data/categories/) keeps after a person is forgotten stays readable.
- **Destroyed after the copy: destroyed again, and what was kept, kept.** Each forgetting does again
  what it did: the ledger holds [which categories it forgot and which it
  kept](/personal-data/ledger-entries/#the-fields-of-an-entry). What a
  [retention](/personal-data/retention/) destroyed is judged by the one accepted then. A category you
  made last longer since brings nothing back. The same few changes of a field are the exception.
- **Restricted or lifted after the copy: [restricted](/personal-data/restricting/) or lifted
  again.** Each change is committed once more with its id and time, whatever the clocks of the
  instances that made them. Their rows leave the queries, their commands are refused, and a lift
  announced is scheduled again.
- **Registered after the copy: gone with it.** Their entry in the ledger finds no key to remove.
- **Everyone else reads as before.** Their keys wrapped under an older version of the tenant's key
  open while the tenant's record holds it, and are rewrapped under the current one. A tenant key
  wrapped under the previous master key opens and is rewrapped too.

### What depends on the ledger

| In the ledger | After the restore |
| --- | --- |
| A forgetting whose commit never happened, recorded by a process that stopped before committing it | Committed at the restored start too |
| A forgetting kept only in the store the ledger [moved from](/personal-data/moving-the-ledger/), named among `formerForgetLedgers` | Committed again at the restored start, or at the next pass of an app the copy was restored under. The restore it tells is counted once |
| Every commit of a person's restrictions | The restrictions the database held, each since when, and the same lifts announced |
| A restriction whose commit never happened, or which the ledger never read | Committed at the restored start too, as it was asked |
| A lift, or an announcement, whose commit the ledger never read | Not made again: [in doubt the person stays restricted](/personal-data/restrictions-and-restores/). The copy is never restricted on less than the database answered, and may be on more |
| What a port disclosed after the copy | Recorded again, from the first disclosure of each category of a person to a [recipient](/personal-data/recipients/), under each implementation, identity and transfer, unless a forgetting of that category came after it: that forgetting tells the recipient |
| Who was [presumed](/personal-data/recipients-over-time/#a-port-declared-late) to hold data no disclosure recorded | [Presumed again](/personal-data/recipients-over-time/#who-is-presumed-after-a-restore), whichever implementation the configuration chooses now |
| Whatever it holds, when it cannot be read | The restored start fails before it serves anything. The next start, once it can be read, applies the whole restore |

### What the copy cannot know

The copy knows what it held on the day of the backup, and what the ledger tells. Where neither
tells, it differs from the database it replaces:

| What happened | What the copy does | What you can do |
| --- | --- | --- |
| A person came back after the backup | Counts their [retention](/personal-data/retention/) from the last activity it holds, and destroys their data once those days are over | Nothing: the restore undid the activity too |
| A value ran out of days while the app was stopped, or in a category its field only passed through | Keeps it for the days of the category the field is in now | [Forget](/personal-data/forgetting/) that category for the person, if it has to go |
| A [move ended a value](/personal-data/ledger-entries/#what-a-move-had-ended) seconds before the restore, or while the ledger was down | Keeps it: the ledger never heard of it | The same |
| Someone was forgotten by newer code, in an entry [this code does not know](/personal-data/forget-ledger/#entries-only-newer-code-knows) | Shows their data until the newer code starts, and counts the entry in `waiting` | Deploy that code |
| Two databases ran at once on one ledger | Applies what either wrote, so it may lose a value its own database held | Give a rehearsal [a ledger of its own](/guides/backups/#trying-a-backup-beside-production) |
| Newer code changed a field's category before the copy caught up | May destroy a value, or keep it for the days of another category | Start the copy [on the code its database ran](/guides/backups/#the-code-to-start-on) |

### For a forgotten tenant, and during a reseal

- **A tenant [forgotten](/personal-data/forgetting-a-tenant/) after the copy stays forgotten.** Its
  key is gone from the tenant key store, so nothing personal of the copy opens. The app that starts
  on it serves nothing, removes the copy's keys, snapshots, remembered answers and read model rows,
  and appends the `TenantForgotten` the copy lacks, under the id and time the store recorded.
- **Until that app starts**, a read model's fields not marked `.personal()` are in the clear in the
  copy, as they were in the database.
- **A copy taken during a
  [reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise)** goes on with it from
  the step the copy holds.
- **One taken before the reseal** holds the keys it replaced. Whoever a forgetting since named is
  forgotten again all the same, since the ledger names the keys a reseal replaced along with those
  that took their place.

### For the app

- **Nothing read from a copy restored under the running app is handed out** before the ledger is
  reconciled with it: not by a read, not by a command, and not to a handler or a port.
- **A start resolves once its read models show it.** Whoever was forgotten, restricted or corrected
  again is so in every read model that serves, fields kept in the clear included. That holds when an earlier
  start stopped half way, and when another instance started beside it. Two starts do not wait: one
  whose projection fails, which is tried again in the background, and one of a [frozen
  tenant](/personal-data/freezing-a-tenant/), which is brought up to date once it thaws.
- **A read model in a database of its own** serves, once the restore is found, nobody the stream
  does not hold, nobody forgotten or restricted since, and everyone else. That holds whichever of
  the two was restored, and from whichever moment.
- **The app goes on.** Projections stay current, new persons register, `forget` and the rotation
  work, and the next normal start forgets nobody again.
- **A failed reconciliation the copy remembers** does not hold the restored start back.
- **In an app that declares no personal data**, which has no ledger, `bounda restored` counts the
  restore and starts the jobs over.

### How restores are counted

`bounda status` counts every restore found, each once, past one on a copy a later restore took back.

| The restore | Is counted |
| --- | --- |
| Found under the running app | Then, and not again by the next start |
| Seen only by an instance that stopped | By the next look |
| Found while the ledger could not be read | Then, and not again when the ledger is reconciled, nor when it takes only later a forgetting the restore lost, nor when two instances count it while the ledger cannot say the latest count |
| Of a copy taken before the newest event an intention in the ledger saw | Even when that intention's commit never reached the ledger |
| Of a copy that lost a forgetting committed a moment before | At once |
| Declared by `bounda restored` again, where handling the last restore left the database | Not at all, unless `--again` says the copy was taken right then, or the ledger tells a restore counted since |

## What runs again

What ran after the copy was taken runs again: scheduled commands of persons nobody forgot, and
reactions to events the copy holds but its subscribers had not reached yet. Effects outside the
database, such as an email, happen twice unless their receiver deduplicates them.

## For adapter authors

`restoreContract` from `@bounda-dev/core/adapter/testing` runs all of this against your adapter.
Give it a fresh database, a ledger store and a former ledger store apart from it, and the engine's
backup and restore:

```ts
import { restoreContract } from "@bounda-dev/core/adapter/testing";

describe("my adapter", () => {
  restoreContract({
    hot: true,
    create: async () => ({
      storage: myAdapter({ url }),
      forgetLedger: myAdapter({ url: ledgerUrl }),
      formerForgetLedger: myAdapter({ url: formerLedgerUrl }),
      backUp: () => takeBackup(),
      restore: async () => {
        await putTheBackupBack();
        return myAdapter({ url });
      },
    }),
  });
});
```

- `hot` says whether the engine restores in place under a running app. `restore` is then given the
  adapter the app opened, through which a file encrypted under the tenant's keys restores, as
  `bounda restore` does.
- Each forgotten person is checked with [`expectForgotten`](/personal-data/testing/), over the
  adapter's `inspect`, every table under its prefix, and over what the app reads back of them.

Bounda runs it on SQLite (`node:sqlite`, and libSQL in the clear and encrypted), PostgreSQL and the
Durable Object, its ledger in a keeper, with the app stopped and, where the engine allows it,
running. In it:

- persons write their data, a backup is taken, some are forgotten, the master key rotates, more is
  written, and the copy is restored;
- a backup is taken, the tenant is forgotten, and the copy is restored;
- the stream and a read model's database of its own are each restored from another moment than the
  other.

Restore counting is also tested against [a model](/personal-data/restores/) of every interleaving of
copies, restores, crashes, two instances and a ledger that fails.

## How it works

**How a read model in another database is found out of step.**

- Bounda keeps, in the storage's database, the furthest checkpoint each subscriber of such a read
  model reached. One whose database stands behind it serves nothing until it is back there.
- Every checkpoint in such a database is marked with the event it stands at. The stream may take the
  same positions again after a restore, so the forgettings the ledger commits once more would never
  reach a checkpoint that stands past them. A mark the stream does not hold at that position empties
  the read model.
- A copy taken in the five seconds before a checkpoint was recorded differs from it as a projection
  that lags does, and catches up as one.
- Sealing appends no event, nor does the rebuild after it. So a copy from before a seal may stand at
  the very checkpoint of the table rebuilt since. Its table keeps the marks of the seals it was
  filled after, which are compared with the stream's.

**What a read is held to.**

- A read checks by the same counters and newest event the passes check.
- It is held to what the instance knew as it started, since all of it may be back by the time of the
  check.
- A read model's database of its own that any instance projected on from behind the furthest
  checkpoint recorded refuses the read too. A copy put back and projected on again stands where it
  stood, with the same rows. So every batch projected there reads that furthest checkpoint, and one
  that moves on from behind it draws a fresh mark beside its checkpoint, which no copy holds.
- A read that starts after another instance projected the database on so, before this one compared
  it again, is refused once. So is one under way when a rebuild run by hand puts its table in place.

**What the check costs.** Each read costs the reads of the check, shared by the reads that run at
once. An export checks once its header is read, and once for each page that holds anything for the
person, before it hands out any of it.
