---
title: Restoring a backup
description: What a restore brings back, what the ledger takes away again, and what old backups still hold.
---

A copy of the database brings back more than forgotten persons: the waits of the jobs that had
failed, which count failures against data the copy holds as it was. So the runtime finds a
restore, wherever it happens, and then:

- reconciles the forget ledger at once, without waiting for `reconcileEvery` or for a wait the copy
  brought back;
- has every instance forget what it knew of its background jobs, the backfill caught up, the
  rotation complete, the pauses after a failure, the dispatcher's backoff, and read the copy again;
- and, on the instance that found it first, clears the waits the copy brought back, on persons,
  keys, the backfill and the reconciliation.

The attempts of handlers, a policy's, a process's or a scheduled command's, stay as the copy has
them: those runs happened, and what they did through a port is not undone. Each find logs

```
the database went back to an earlier copy; background jobs start over
```

and `bounda status` counts the restores found. How it is found depends on when the copy came back:

| The copy was restored | Found by | What is guaranteed |
| --- | --- | --- |
| under the running app | every instance, on its next pass, before it delivers an event or claims a scheduled command, or within five seconds in the `web` role; with a forget ledger, also by every query and export, and by every command and run of a handler that concerns a person, before what it read is handed on | Any copy taken before the last write the instances saw, before the newest event an instance read or committed, or, with a forget ledger, before the last mark the ledger holds, which an instance that stops after the copy came back raises past what it saw. A copy taken after all of them differs from the database in nothing but waits, which the jobs read again anyway. |
| while the app was stopped, with a forget ledger | the first instance to start, before it serves anything | Any copy taken before the last mark the ledger holds, which follows every move of the counter and a stop after any write, before a commit the ledger holds and the copy does not, however young, or before the newest event an intention in the ledger saw. A copy goes unseen only when nothing reached the ledger after it was taken, no move of the counter, no commit and no intention written past it: that takes a crash within five seconds of the writes the copy lacks, or a ledger down from them until the app stopped. What the ledger holds of them as intentions is applied again all the same, and `bounda restored` counts the restore. |
| while the app was stopped, without a ledger, in an app that declares no personal data | `bounda restored`, which you run after restoring, or the first instance to start after `bounda restore`, which counts the restore in the copy it puts back | What you declare, or what `bounda restore` counted: the database alone cannot tell a copy from itself. |

Under the running app, every instance moves a counter in `bounda_checkpoints` one forward after
it wrote, at most every five seconds, and remembers what it read: a copy holds less, and the
first instance to see it counts the restore in another row, with the time it counted it, which
every other instance then sees changed, even when the count, made while the ledger could not say
the latest, took a number already counted, or a lower one. An idle instance writes nothing, so neither does its
watch. Every instance also watches the newest event it read, or committed as a forgetting, at its
position: events are only ever appended, so a copy that lost it is found at once, even one taken
in the five seconds before the counter moved. A pass that finds a restore reconciles the ledger before the dispatcher delivers
anything or the worker claims anything, so a scheduled command of someone the copy brought back
never runs. While the ledger cannot be read, the policies, processes and scheduled commands wait, and a pass tries it again every five seconds ([commands and pending work](/guides/after-a-restore/#commands-and-pending-work)); a worker's pass also runs its periodic reconciliation first, so a restore the ledger
tells is handled before anything is claimed or the retention forgets anyone, whose forgetting would
otherwise append an event where the copy lost one and hide it. [Backups and restores](/guides/backups/) has the steps for each engine. With a forget ledger the
counter is also raised in the ledger, as a mark outside the database, which is how a start tells
a copy restored while the app was stopped, and every pass reads it, before the database, so a
copy another instance told the ledger of is found by one that saw nothing of what it lost, and
no move of the counter passes a mark nobody compared. An instance that stops after the copy came
back, before it looked again, counts nothing but raises the mark past what it saw, for the next
look to count. The count of restores goes to the ledger as well: a copy brings back the count it
held, and the next restore still counts past every one found before; a database holding fewer
restores than the ledger counted since the latest restore it counted is a copy from before that
count, a restore. A committed forgetting,
restriction or redaction the ledger holds that the database does not, written after the latest
restore counted, is a restore too, whatever the counter says, found by the reconciliation that
applies it again, at a start, on a round or before a freeze, at once however young it is, or that
finds nothing left to apply, when the same reconciliation forgot that person by an earlier entry.
One written by the time the latest restore was counted is what that restore lost, or one before,
however late a read shows it or the ledger takes it, as a write given up for its timeout and landed
later is, and tells no other: the database keeps the time of the latest restore counted, which a
copy brings back as it held it. An intention whose
commit never came is applied again and is no restore: a process that stopped, or a transaction
that failed, between the intention and the commit leaves no count behind. An intention keeps where
the database stood when it was written, its newest event and its restore generation, after
raising the ledger's mark to that generation: a database at a lower generation, or holding fewer
events, which are only ever appended, went back since, a restore whether the intention committed
or not, unless the intention was written by the time the latest restore was counted, which it tells
already. A commit the ledger does not take as it returns, or while a call to it hangs, is
appended again before every look for a restore and at stop, and a mark it did not take is raised
again on the next look, so a ledger down for a while tells a copy taken before as soon as it is
back. A mark raised before the latest restore counted, which that count could not read, or which
landed only after it, is what that restore left behind: the generation goes past it, counting
nothing, and what the instance read before the copy came back is still compared with the database
as the copy left it. An intention written before the instance started is also compared with
where its first reconciliation found the database, so events the instance appended while no
reconciliation could read the ledger do not hide the ones the copy lost. A forgetting never
depends on the mark: what a restore that goes unseen leaves is waits, which end on their own within
an hour.

An app without a ledger, one
that declares no personal data, has nothing outside the database that says it went back: run, after
restoring:

```bash
bounda restored
```

`app.restored()` is the same in code. It counts the restore, so running instances learn of it
too, clears the waits, and reconciles the ledger at once when there is one. It counts each restore
once: it raises the ledger's mark before it counts, so a ledger that refuses fails it with nothing
counted; one that failed after that is finished, not counted again, by
whichever comes first: the next pass of the instance that called `app.restored()`, running it
again, or the next start. `bounda restored` ends when it fails, so run it again. Run again while the database stands exactly where handling the last restore left
it, or after a start or a `bounda restore` that counted the restore, it counts nothing and resolves
`{ counted: false }`. A copy taken at that very moment, restored after the database went on and
crashed before the counter moved, is the same database, and the ledger holds nothing that tells it
either: only you know which it is, and `app.restored({ again: true })`, `bounda restored --again`,
counts it. Once the database was written to, running it again counts another restore: a copy taken
since cannot be told from the database it was copied from, and counting one too many is the safe
side. A copy taken while it ran, restored later, is another restore too: the ledger's mark tells
it, and it is counted. Two instances that handle restores at once leave where the database stood
after the later of the two.

Restore counting is tested against a model of the database, the ledger, backups taken and restored
at any point, crashes and stops, two instances at once, a ledger down or late, and `bounda
restored`: across tens of thousands of interleavings of up to forty steps, every restore that what
the database, the ledger and the running instances hold proves is counted, once, and nothing else
is. Where it counts nothing, the model shows a world without the restore that every look reads the
same: a copy taken between an intention and its commit, the ledger down from the commit until the
instance was gone, is a commit that failed; and an instance whose newest event a copy lost, while
another instance counted a restore since it last read, cannot tell that count from one of this
copy, and takes it as such. Each restore is handled once even when an instance counts one while the
ledger cannot be read and has not read a count made a moment before, and its count then takes that
count's number: every ledger keeps every count with its time, so `bounda status` counts past both
once the ledger can be read again. The model also restores copies through the adapter, as `bounda restore` does in
place on SQLite, whose count the first instance that finds it takes; two such restores with no look
between are handled once, and each is counted.

## Old backups

The ledger handles a backup once it is restored. Rotating the [tenant's key](/personal-data/rotating-keys/#rotating-the-tenants-key)
handles the others: retiring the older version once every backup it covers has expired leaves those
backups unreadable as a whole, the forgotten persons with everyone else. A tenant's backups need
nothing of the kind once the tenant is [forgotten](/personal-data/forgetting-a-tenant/): its key is gone, and with
it every copy. After a [reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise), a backup taken before it holds
keys that no longer seal anything the database holds: it opens only through the versions of the
tenant's key the reseal replaced, and opens nothing once they are retired.
