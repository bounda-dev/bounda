---
title: The forget ledger
description: The list of who was forgotten, kept apart from the database, so a restored backup forgets them again.
---

Restoring a copy of the database taken before someone was forgotten brings their key back, and
with it their data: the only record that they were forgotten was in the database the copy
replaced. The ICO's guidance for backups is to put them beyond use while they exist and, when one
is restored, to apply the erasures again. A forget ledger is how Bounda does the second part.

## What it records

The ledger is a record of every forgetting kept outside the database: for each `PersonalDataForgotten`,
the person's id, the event's id, its time, its reason, the categories it asked for, `null` for
the person as a whole, the fingerprints of the keys in force it covers, and who asked for it, by the
id [`as`](/concepts/ids-causation-and-correlation/#who-acts) gave them, and nothing else. It is
a suppression list, the one thing about a forgotten person that has to outlive their data, so it
holds no field of theirs; a fingerprint is a check value of a key, which opens nothing and names
nothing once the key is gone. Forgetting someone again forgets what that forgetting asked for: a
withdrawn consent again, never the person as a whole, nor the invoices a legal obligation keeps,
and those kept again while their retention runs; a forgetting that only ended what an earlier one
kept asks for nothing, since the retention ends it again on its own. Every change of a person's
[restrictions](/personal-data/restricting/#restrictions-and-restores) and every [redaction](/personal-data/correcting/) goes
to it too, with the events and fields asked for, ids and names alone, and who asked for it the
same way. Give it a store a restore of
the database does not touch:

```ts
import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }) },
    },
  },
});
```

Its `store` takes any adapter pointed at another database, where it creates its table,
`bounda_forget_ledger`, the two of its marks and its fence beside it, and `bounda_migrations`, which
versions them (see [what an adapter creates](/adapters/#what-an-adapter-creates)), with the
adapter's `tablePrefix`, the first time it is used: a SQLite file
on another disk or volume for an app on one machine, `postgresql({ url })` on another server, or a
schema of the same server backed up apart. A plain file of the app's own making would be the same
thing with less: the SQLite file already is one, written atomically. An adapter that points at the
storage's own database, which a restore would roll back with it, fails the start with a
`ConfigurationError`. The table keeps each tenant's entries apart, so tenants can share one
ledger. A project from `create-bounda` on Node comes with one: `./ledger/forget-ledger.db` with
SQLite, left out of Git, or a third PostgreSQL database in `FORGET_LEDGER_URL`, since the
instances of a server deployment share one ledger, which a file on one host is not; on Cloudflare,
the keeper below.

An app that declares personal data, a field marked `personal()` or `person()` anywhere in the
registry, a read model that projects bounda's `PersonalDataForgotten`, or a category in
`bounda.personal-data.ts`, does not start without a ledger: `createApp`,
and so `boot`, the CLI, every host and a Durable Object, fails
with a `ConfigurationError` that names what declares it and what to set, and with the generated
`.bounda/register.d.ts`, `defineConfig` makes it a type error. `memory()`, and SQLite in memory
(`sqlite({ memory: true })`), bring a ledger of their own in memory, as they bring their keys,
since nothing they keep outlives the process to be restored;
so does a test app over any adapter (see [In tests](/personal-data/testing/)). A configured `forgetLedger`
always wins. An app that declares no personal data has no person to forget, and needs none.

On Cloudflare a restore of a Durable Object's storage goes back to a point in time, the ledger
with it if it lived there, so the ledger lives in the tenant's keeper, another Durable Object in
the same jurisdiction:

```ts
import { cloudflare, durableObjectForgetLedger, durableObjectTenantKeys } from "@bounda-dev/cloudflare";
import { defineConfig, masterKey } from "@bounda-dev/core/config";

const storage = cloudflare({ jurisdiction: "eu" });

export default defineConfig({
  storage,
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY", location: "eu" }),
      tenantKeys: durableObjectTenantKeys({ storage }),
      forgetLedger: { store: durableObjectForgetLedger({ storage }) },
    },
  },
});
```

The Worker exports the keeper's class, `createBoundaKeeper({ registry, config })`, bound as `KEEPER` (see
[Cloudflare](/adapters/cloudflare/#tenant-keys)). There is no ledger in Workers KV, which shows a
key it has taken after no stated bound (see [Cloudflare](/adapters/cloudflare/#the-forget-ledger)).
Anything else is a ledger of your own through `defineForgetLedger`. Its store must be strongly
consistent: every write the ledger accepted, an entry, a mark, a fence, a prune or a clear, shows to
the next read that starts after the write resolved, whatever instance, process or connection reads.
The reconciliation reads past a cursor and never looks below it again, so an entry a read shows
late, however briefly, is never applied again after a restore, and a person a restore brought
back stays readable. A store whose reads may lag its writes, as an eventually consistent key-value
store or a replica read before it caught up (point a database's ledger at its primary), cannot
keep one, whatever delay it would declare: a
ledger that still sets `visibilityDelayMs` fails the start with `ConfigurationError`, and the
type refuses it. A ledger of your own receives the host's
environment, the tenant (`default` for an app that names none), `keepForMs` and
`reconcileEveryMs` when the app starts, and keeps its tenant's entries apart from every other's: it keeps every field of an entry, the
reason, the fingerprints and who asked for it included, which the reconciliation decides by, and adds none of its own,
since a field Bounda does not know reads as one a later version wrote, whose entry waits for it, and `committed: false`
on an intention until the same entry is appended without it, in the same call or a later one,
after which it reads committed whatever is appended again, with the `restriction` of the entry that
turned it committed when that names one, which says the lifts announced a restriction called off
as it committed where its intention could not, and nothing else of what is appended again, and an
intention's `reached`, where the
database stood when it was written, which it may drop once the entry is committed, and a
disclosure's `laws` as they were appended, never derived again, which `ledgerDisclosureOf` from
`@bounda-dev/core/adapter` reads back, and `null` for one it cannot read, one stored before
disclosures kept their `laws` included, which nothing derives, which must never be read
as an entry without a disclosure, a forgetting of the person as a whole: a ledger fails the read
rather than leave it out, but for the entries of disclosures stored before they kept their
`implementation`, which a ledger of your own removes; its `read` returns
entries in the order of their time, then of their event's id, both compared by code point, and `byForgetLedgerOrder` from
`@bounda-dev/core/adapter` sorts them so, and, given a `personId`, only that person's entries, which a
lift reads for the restrictions asked of the person: a ledger that ignores it is read whole instead,
and still works; its `readLanded`, required, returns them in the order it
took them, each with `landed`, past every value it gave a write before, past the `landedAfter`
its `append` was given, the highest landing the database has read, and no lower than the time
the write landed in milliseconds times `LANDED_PER_MS`, an entry turned committed landing again and
one appended again unchanged staying where it landed, and `byLanding` sorts them so: the
reconciliation reads the ledger by landing alone, never by time, so a write that lands late is read
however old its time, and a ledger without `readLanded` fails the start with `ConfigurationError`,
and the type refuses it; its optional `prune` removes the entries older than a
time and resolves to how many it removed, which the access log records; its optional `tenants` lists, in code-point order, every tenant whose entries its store holds,
which [`bounda forget-ledger prune --all-tenants`](/personal-data/ledger-upkeep/#keeping-the-ledger-short) reads; its optional
`storeId`, compared with `===`, is the same for every ledger opened over one store, whichever tenant,
such as the name of its database, never a secret, which tells the prune that definitions made anew
for each tenant share that store, and, as text, tells a copy of the store apart from the store it
was copied from, and is required of one whose definition opens another store
depending on the tenant; its optional `forTenant(tenant)` gives a ledger over its own store for
another tenant, keeping that tenant's entries apart and telling the same `storeId`, which a
definition that opens another store depending on the tenant gives, so a tenant's entries in a
store its definition no longer opens for it are [listed, pruned and applied again](/personal-data/ledger-upkeep/#keeping-the-ledger-short)
there; an entry's `appliedAgain`, on the record of an entry applied again by hand or on the copy of
one [carried](/personal-data/ledger-upkeep/#keeping-the-ledger-short) while it waits, is kept as appended, its `committed` when
`true` included, and `ledgerAppliedAgainOf` from `@bounda-dev/core/adapter` reads it back, `null`
for one it cannot read, which must never be read as the entry it applied: a ledger in a database
fails the read, or leaves the entry out; its `readMark` and `raiseMark` keep marks, numbers whose
highest only goes up, each value with the time the runtime raised it at, which the runtime uses to
tell a copy [restored while the app was stopped](/personal-data/restores/), and its store from every other: it keeps every value with each time it
was raised, highest first and each value at its earliest time first, until its `pruneMarks` removes
those raised before a time but the highest of them; one without `pruneMarks` may keep the highest
value alone, with the time it was first raised, and then counts one restore fewer after two
instances count with one number; its `clear` removes every entry and mark of
its tenant, which the runtime calls once the tenant is [forgotten](/personal-data/forgetting-a-tenant/) and every
recipient told, and resolves `false` when it removed part only, so the runtime calls it again at
its next pass, and leaves its fence as it is; its `fence`, a `TenantFenceStore`, is the tenant's
[freeze](/personal-data/freezing-a-tenant/) or forgetting there: once raised, `append` and `raiseMark` reject
with its error, which `fenceError` makes, and write nothing, and `set` resolves once the writes
under way ended, `nextFence` saying what it leaves (`forgotten` is final): given `{ expected }`,
the fence asked for, its `token` kept, only while the fence stands as expected, token included,
compared and set in one atomic step, which [freezes on several instances](/personal-data/freezing-a-tenant/) rest
on. A ledger several
instances write checks the fence in the same atomic step as the write, a transaction or a compare;
one only the tenant's own writer writes may check it in that writer.
`forgetLedgerContract` from `@bounda-dev/core/adapter/testing` is the test it has to pass, a write
read back at once from a ledger opened anew among its cases.

## What the runtime does with it

Every forgetting writes its intention to the ledger first, and commits after: `forget`, a policy
or process, the retention, `forgetAgain`. So does every restriction, redaction and first
disclosure; a lift of restrictions and its announcement are written once they commit. Nothing is forgotten, restricted, redacted or disclosed that the ledger has not taken:
an intention it does not take, refused or not answered within its `timeout`, fails the call with
[`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable), the ledger's error as its `cause`, and
nothing is changed, so trying again is safe; a policy's run fails and is retried as any other, a
port that would disclose is not called, and the retention holds the person and tries again later.
Commands that touch no personal data never call the ledger.

The intention is the entry the forgetting will be: its event's id and time are set before the transaction, and the transaction appends the event with
them, so the ledger and the database name one forgetting by one id. A policy's or process's
`forget` writes it just before its run's transaction opens, once the run has decided. The entry
reads `committed: false` until the commit returns, which appends it again as committed, as the
stream's copy does after: a committed entry the database lacks was undone by a restore, an
intention it lacks may never have committed.

An intention the ledger's fence refuses, the tenant [frozen](/personal-data/freezing-a-tenant/) or forgotten,
fails the forgetting with the fence's error, and nothing is written. What
happens to an intention whose commit does not happen, because the process stopped in between or
the database refused the transaction, is the same in every case: the next reconciliation
commits it, since forgetting is what was asked, and counts no [restore](/personal-data/restores/) for it. A `forget` that rejects after its intention was
written still forgets the person then; calling it again forgets them at once, and is never an
error. The retention is the one exception, as it decides on the person's activity: a forgetting
the retention made is committed again only while the retention would still forget the person,
read on the database as it is then, so a person who came back, or whose processing was
restricted, keeps their data.

The intention keeps who asked for the forgetting, as a redaction's does, and the stream's copy
keeps who its event names. A forgetting or redaction committed later than its call names that
actor in `metadata.actor`, as the call would have: one the reconciliation commits after its process
stopped, or again after a restore, and one [applied again by hand](/personal-data/ledger-upkeep/#keeping-the-ledger-short) or by
`bounda forget --from`, over whoever applies it. An entry that names nobody, as the retention's, is committed again by nobody,
or by whoever applies it by hand.

An intention names the key the person held when it was written, and a reconciliation commits it
only while the person still holds that key: a key they hold that it does not name was given to
them after, as when they come back and register again, and is kept. That also settles the order
between several intentions of one person, which never changes the result: each commits only while
the key it names is there, so the first to commit destroys it and the others find it gone. A
reconciliation leaves an entry younger than a minute, `FORGET_LEDGER_GRACE_MS` from
`@bounda-dev/core`, to the next one, due once it is old enough: it may be the intention of a
forgetting still committing, which then commits with its own actor. After a restore the instances find, it
commits them at once: the copy cannot be committing any of them. An entry that holds a field this
version of Bounda does not know, as a kind of entry a later one adds, or a change of restrictions of
a type it does not know, is never applied as another kind, which as a forgetting would forget the
person as a whole: the reconciliation leaves it for the newer code that wrote it, applies the rest,
and counts it in `waiting`, and `applyAgain` and `forgetAgain` reject with
[`ForgetLedgerEntryAheadError`](/reference/errors/#schema_ahead) before applying any entry.

A `forget` that rejected once its intention was written is [recorded](/personal-data/access-log/#erasures-restrictions-and-redactions)
`failed`; the reconciliation that commits it then is recorded as one `reconciliation`, which counts
it in `intended`, as it counts every entry it applies, by kind.

The event store is also the ledger's outbox: a subscriber of the dispatcher, `forget-ledger`,
copies every `PersonalDataForgotten` to the ledger again in batches, with a policy's guarantee,
and the ledger keeps one entry per event however often it receives it, committed from the first
copy. So an intention whose commit the process did not live to append again as committed is
marked committed all the same: a batch the ledger refuses is delivered again, and the subscriber's
lag in `getLag` and `bounda.dispatcher.lag` shows how far behind it is. Configuring a ledger on an
app that already forgot people copies those forgettings first.

When the app starts, before it serves anything, it reads the ledger past a cursor the database
keeps, where the last write it read landed in the ledger, and commits again, under its own id, time
and reason, each forgetting the database does not hold whose person still holds a key it names.
The ledger hands its entries out in the order it took them, so an entry that lands long after its
time, as one whose call was given up for the ledger's timeout and committed only later, is read all
the same: a SQL or Durable Object ledger numbers each write as it commits, behind every one before.
No clock decides what a read reaches. Every write lands past the highest landing
the database has read, whatever the clock of the instance that writes it says, so one written by an
instance whose clock runs behind, or in a store the ledger just moved to, is read all the same. The
database keeps a cursor for each store the ledger is kept in, told apart by a mark the store holds
(`forget-ledger:store`), kept under a name of the configuration that names the store, so a store it
never read, as one the ledger moved to, or a copy the configuration names otherwise, is read from
its first entry, and instances still on a configuration that names the store it left, while a
deploy rolls out, never move the cursor of the new one. Each store the configuration names among [`formerForgetLedgers`](/personal-data/ledger-upkeep/#moving-the-ledger) is read
the same way, after the ledger in force, from the cursor the database keeps of it. After
a normal start that read returns next to nothing. After a restore the cursor went back with the
copy, and the read returns exactly the forgettings made since the copy was taken, the intentions
whose commit never happened included; the read models that show those persons hear of it before
the start resolves, and the app logs how many it committed again, and how many of those were
intentions whose commit the ledger never heard of:

```
committed again forgettings the database did not hold
```

An entry whose forgetting the database holds is skipped even when the person holds a key, since
that key was given to them after they were forgotten. The check and the forgetting are one
transaction, so instances starting together forget a person once. A Durable Object does it on
every cold start; restoring its storage restarts it.

While the app runs, it reads the ledger again every `reconcileEvery`, five minutes unless you set
it. One instance takes each round, whichever finds it due first, and the time of the last round is
kept in the database, so a restore takes it back too and cannot hold the next round off. The
round runs on the worker's passes, in every instance whose role runs the worker; a Durable Object
runs it on the passes it wakes for, never waking for it alone, since restoring its storage
restarts it anyway. A database restored under a running app is reconciled at once, on the next
pass that [finds the restore](/personal-data/restores/).

Each call to the ledger is given up after its `timeout`, ten seconds unless you set it, with
[`FORGET_LEDGER_TIMEOUT`](/reference/errors/#forget_ledger_timeout); the call may still land after it. The
`timeout` bounds each call, not the start: the start waits for the reconciliation however long it
takes, and a ledger it cannot read fails it with
[`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#forget_ledger_unreconciled), the ledger's error as its `cause`;
starting again tries again. The CLI's commands that start the app need the ledger too;
`bounda forgotten` does not, since it reads the event store without starting the app. A round that
fails while the app runs is tried again by the worker after 30 seconds, then twice as long after
each failure, up to an hour. The wait is kept in `bounda_checkpoints`, beside the cursor, so every
instance waits for the longest and a restart backs off from where it was, though a start always
tries once; the first reconciliation that succeeds clears it. While the last round failed, or a
restore found under the running app is not reconciled yet, `getLag()` says
`forgetLedger: { reconciled: false }`; alert on it. An
app without a ledger, one that declares no personal data, reports `forgetLedger: null`.

While it runs, the app also checks after every query, export and read of the dead letters and the
subscribers' failures that the database did not go back to an earlier copy, and hands out nothing
read from one before the ledger is reconciled with it: see
[reads after a restore](/guides/backups/#reads-after-a-restore).

The availability of everything personal depends on the ledger's: while it is down, forgetting,
restricting, redacting and disclosing fail with an error worth retrying, and the app does not
start, though a running app goes on serving every other command. Give it a store at least as
available as the database. In exchange no forgetting is lost to a restore: each is in the ledger
before it commits. An intention the ledger did not take within its `timeout`, whose forgetting
failed, may still land after it, and is then applied by a later reconciliation that reads it, as
forgetting is what was asked. Keep the `forget-ledger`
subscriber's lag near zero, as for any other.
