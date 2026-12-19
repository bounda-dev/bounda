---
title: Keeping the forget ledger
description: Prune it, move it to another store, and apply it by hand.
---

The [forget ledger](/personal-data/forget-ledger/) keeps itself. Three things are yours to decide: how
long an entry stays, which store holds it, and when to apply it by hand.

## Keeping the ledger short

The ledger only matters for backups you can still restore. With `keepFor`, an entry older than
that is removed: set it a little longer than your oldest restorable backup.

```ts
forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }), keepFor: "35d" },
```

The instance that takes a periodic round prunes after it, through the ledger's `prune`, keeping
the oldest entry the round left to apply later, as a [redaction that
waits](/personal-data/correcting/), and every one after it, and a forgetting older than `keepFor`
is not appended at all. A ledger of your own without `prune`
expires each entry on its own instead, `keepFor` after its forgetting, and never one before an
entry of an earlier time, so the withdrawal of a [refused
redaction](/personal-data/correcting/), a millisecond after its intention, outlives it. A backup older than
`keepFor` brings back whom the removed entries named, so when you keep backups longer, raise it
first. Without `keepFor` entries are kept until their tenant is [forgotten](/personal-data/forgetting-a-tenant/):
ids, times and fingerprints only, but still the ids of people who asked to be forgotten. The
keeper prunes its own on its alarm.

A ledger that erases its entries on its own, the keeper or one without `prune`, would let go an
entry the rounds leave to apply later once it is `keepFor` old, whatever the app's prune keeps. So
a round that leaves an entry half of `keepFor` old, or `keepFor` less `reconcileEvery` when that
comes sooner, so the round after still finds it, copies it under its own time and a new id: an
entry that names it in `appliedAgain`, which every reconciliation, the prunes and
`bounda forget-ledger stranded` read as it, and `status().forgetLedger` counts once with it. The
copy is an intention, which tells no restore, and names in `appliedAgain` with `committed: true`
an entry the ledger read committed, so a lift or an announcement of a lift the ledger read
committed is still committed again from its copy once that entry is gone. Once
the latest copy is that old, it copies that one again, so one stands for the entry until code that
can apply it runs. `forgetLedgerCarryAge` from `@bounda-dev/core/adapter` gives that age, for a
ledger that erases its entries on its own and wakes an app that sleeps by then. A round that fails
on an entry only newer code can read, as code rolled back to an earlier release does, copies the
same way that entry and every entry it reads after it that the database does not hold, without
reading their events, and any round, the restrictions the ledger knows only as they were asked
that it leaves to the next ([restrictions and restores](/personal-data/restricting/#restrictions-and-restores)). A round that
fails reads on from where it stopped only to find the latest copy of each entry it left, and copies
nothing when it cannot read on the ledger in force, where copies are made, so it never copies an
entry again while its copy is young: until it can, a ledger that erases its entries on its own
lets go each one left once it is `keepFor` old, a restriction known only as it was asked included,
which then never commits. A former ledger it cannot read on holds only copies made while it was in
force, and costs one copy more at most.

A ledger in a SQL database is pruned by an app of its tenant that runs. For a
tenant whose app does not run, a stopped one, one that starts only now and then, or a forgotten one
whose recipients are not all told, prune it from the project's root, on a schedule as the backups
run:

```bash
bounda forget-ledger prune --all-tenants
```

It removes an entry older than `keepFor` only once the tenant's database no longer needs it: once
the database's reconciliation has read past it, in the order the ledger took its writes, so an
entry that landed late stays until it reads it, or the database holds what it records. An entry the
database has yet to apply stays, as one a copy restored while the app was stopped lacks, so that
copy is still forgotten again at its next start, after which the next prune removes it; the command
says when it kept one. A forgotten tenant's ledger is pruned past `keepFor` alone, as its app does.
It runs safely beside the tenant's running instances. Each prune, the command's and the runtime's,
is recorded in the [access log](/personal-data/access-log/#erasures-restrictions-and-redactions) with how many entries it
removed, the command's as `--actor`. A ledger that erases each entry on its own, with no code
running then, has each recorded as it is written instead, with when it goes, as
`expireForgetLedger`.

An intention whose commit never happened, a forgetting that failed and was asked again, goes too
once nothing can apply it, decided as the reconciliation decides it, with the project's registry
and configuration: the database stands where the intention was written or further, so it tells no
restore, and the person holds no key it covers and names, as the app's categories read them, or,
for a forgetting for inactivity, the retention would not forget them now; for a lift of
restrictions or its announcement, the ledger never read its commit, which nothing makes again; for
a redaction, no field it names holds a value the person's keys still open, as the app's aggregates
mark them. A commit the database lacks goes
the same way once nothing can apply it, if written by the time the latest restore it counted was,
which that restore lost and which tells no other. So the command loads the registry
`bounda generate` writes, as every command that reads the app's modules does.

`--tenant` names one tenant. `--all-tenants` prunes every tenant whose entries a ledger's store
the configuration names holds, each through its own configuration: starting from `--tenant`, or
the default tenant, it lists that tenant's ledger and its tenant key store, then does the same
for every tenant they name, until none is new, reading each store once. A configuration that is
a function of the tenant and gives each tenant a ledger of its own is covered that way, through
the tenant key store they share. One that gives each tenant both stores of its own, so that no
store lists the others, names its tenants in a `tenants` export of `bounda.config.ts`, a list or a
function that resolves to one:

```ts
export const tenants = () => (process.env.TENANTS ?? "").split(",").filter(Boolean);

export default defineConfig(({ tenant }) => ({
  storage: postgresql({ url: process.env.DATABASE_URL, schema: tenant }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: `./keys/${tenant}.db` }),
      forgetLedger: { store: sqlite({ path: `./ledger/${tenant}.db` }), keepFor: "35d" },
    },
  },
}));
```

Two adapters of one kind with the same options are one store, and so are ledgers that give one
`storeId`, as an adapter's ledger does, whichever definition opens them: a configuration that
defines its ledger anew for each tenant, over an adapter or a database it names, is one store,
visited once, every tenant it holds pruned in that visit. A ledger of your own without `storeId` is
a store per definition, so define it outside the function, or give it a `storeId`, or each
tenant's resolution makes another store of it, pruned for every tenant it holds. A definition that
opens another store depending on the tenant gives its ledgers a `storeId` and a `forTenant`: a
tenant that moved leaves its entries in a store its definition opens for another tenant now, which
the prune reaches through that tenant's ledger, and prunes for that tenant alone. Each store is
opened as an app opens it, which creates its table where it is missing. A tenant whose
configuration or stores cannot be read is named on stderr, as is one whose entries sit in a store
whose ledger gives no `forTenant`, and the others are pruned. `pruneTenantForgetLedger` and `listForgetLedgerTenants` from `@bounda-dev/core`, with
`projectConfig`, `registry` and `tenants()` from `loadProject`, do the same in code (see the
[CLI](/reference/cli/#bounda-forget-ledger-prune)).

Every store reached is pruned for every tenant it holds, a store the tenant's configuration no
longer names included, as one it named before its ledger moved. There an entry goes only once the
database holds what it records, or nothing can apply it, whatever the cursor read: what the store
would prove of the database, read again, stays. Name the store left among
[`formerForgetLedgers`](#moving-the-ledger), so the app reads it. An entry older than `keepFor` the
database has not applied, kept in the store left behind, that something would still apply, as the
reconciliation decides it, that the ledger the configuration names lacks, or holds only where its
reconciliation has read past, and that the store left holds from before where the
reconciliation reads it, or at all when the configuration does not name it among
`formerForgetLedgers`, no app applies: the command says so on stderr and fails until it is applied again by hand,
after which the next prune removes it. A committed entry the database lacks that nothing applies
any more, a forgetting whose keys an earlier one applied again destroyed, say, stays there while
it tells a restore, written after the latest one the database counted, and the command says nothing of it.

To apply them again, list the tenant's entries no app applies, and apply the list:

```bash
bounda forget-ledger stranded --tenant acme > stranded.jsonl
bounda forget-ledger apply --tenant acme --from stranded.jsonl --actor ops-ana
```

`bounda forget-ledger stranded` reads every store reached, as `--all-tenants` reaches them, for
the tenant's entries, through another tenant's ledger where its own definition does not open the
store for it, and prints, one line of JSON each with the tenant whose entry it is, those its
database lacks, that something
would still apply, and that no reconciliation reads: in a store its configuration no longer names
as its ledger, unless the ledger it names holds them, or the record of their application by hand,
where its reconciliation reads, or the store is among its `formerForgetLedgers` and they sit where
the reconciliation reads that store; or in that ledger, from before there, unless such a record
sits where it reads. A forgetting for inactivity is left to the retention, which decides it again on its
own. `bounda forget-ledger apply` applies each line again, a forgetting, a change of restrictions,
a redaction or a disclosure, in the order given, but for the restrictions the ledger would know
only as they were asked, applied after the rest, as the reconciliation would: decided by the same
checks in the transaction that applies it, under its own id and time, after the app reconciled
the ledger the configuration names first, so the restore what the reconciliation applies tells is
counted, and only once that ledger takes the record of its application: an entry of its own, made now, whose
`appliedAgain` names the one applied. It applies no line of another tenant than the one it serves.
One command takes every kind because the order matters: a
restriction applied again calls off the lifts announced it finds on its ground that do not name it, and a store left
behind holds them interleaved with the rest. Nothing tells that order across two commands: apply
the lifts announced before such a restriction, or both in one list. An entry the database holds is `held`, so the list applies twice
safely; one the ledger the configuration names holds where its reconciliation reads is left to
it, since what the reconciliation applies of an entry the database lost tells it a restore, a
lift, or its announcement, whose application stopped after its record and before its commit
included: the record names it read committed, and the reconciliation commits it from there once
the record is older than `FORGET_LEDGER_GRACE_MS`; one nothing applies any more is refused. A redaction that applies none of its fields while an instance of
the previous code runs, as [a correction](/personal-data/correcting/) of an event stored in an older
shape may, is left to the reconciliation too: the record of its application waits in the ledger
until that instance stops, or, for a field it names as only that shape holds it, until the backfill
writes the event in its current shape. `--actor` names who does it in each event appended and its
log line. A backup taken between an entry's time and when it was applied again lacks it, and its
cursor read past the entry's time: restored, its reconciliation reads the record of the application,
made after, and applies the entry again, counting the restore its loss tells as it counts any
entry's, with nothing to run by hand. The record is pruned `keepFor` after it was made, so a
`keepFor` as long as the backups kept covers every one taken before it. `listStrandedForgetLedgerEntries`
and `app.applyAgain(entries, { actor })` do the same in code.

## Moving the ledger

A configuration may name another store as `forgetLedger.store`. The store left behind keeps what
it held, the ids of the persons forgotten, restricted, redacted and disclosed to, and once no
configuration names it nothing reaches it. Name it in `formerForgetLedgers`, beside the one in
force:

```ts
forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger-v2.db" }), keepFor: "35d" },
formerForgetLedgers: [sqlite({ path: "./ledger/forget-ledger.db" })],
```

The app's [reconciliation](/personal-data/forget-ledger/#what-the-runtime-does-with-it) reads each former ledger after the
one in force, at the start, at its periodic pass and wherever it finds a restore, as it reads the
ledger in force: by landing, from the row the database keeps of where it last read that store,
which a copy restored brings back as it held it. A copy taken before the move, or before a
forgetting the ledger kept only in the store it left, is forgotten again with nothing to run by
hand, and a committed entry there that the database lacks tells a restore, counted once though
the ledger in force holds a copy of it. The app opens each
former ledger when its reconciliation first reads it, at the start, and keeps it open until it
stops: one that cannot be opened or read fails the reconciliation once the others are read, which
is held and tried again as for a ledger in force that cannot be read, and fails the start, and so
does freezing a tenant, which applies every entry the database lacks first. Until it answers, the
reconciliation commits none of the restrictions the ledger knows only as they were asked, and,
since whether it holds anything of a person is known only by reading it, no lift of any person
commits: the lift come due waits, spending none of its attempts, and is applied once the store
answers, and `unrestrict` rejects ([restrictions and restores](/personal-data/restricting/#restrictions-and-restores)). Take a
store that will not answer again out of `formerForgetLedgers`, or the lifts come due wait for it:
the next reconciliation commits those restrictions, and the lifts waiting are applied. What only that store held
is lost with it: a copy restored from before those entries lacks them, and a restriction committed
without them calls off none of the lifts announced there; named again once it answers, the store
gives them back, and such a lift then stands beside the restriction that had called it off.
Each is opened with the `keepFor` of the ledger in force, as every walk opens it, so a keeper left
behind keeps its entries that long, and until the tenant is forgotten without one. A
configuration may name former ledgers and no ledger in force: the reconciliation reads them alone,
with the defaults of `forgetLedger`, and a keeper left behind keeps its entries until the tenant is
forgotten. Copying each tenant's entries to the new
store before the move is not needed; an entry read in both is applied once.

The periodic reconciliation then prunes each former ledger that prunes, SQLite, libSQL,
PostgreSQL or a keeper, past the `keepFor` of the ledger in force, after that ledger, as `bounda
forget-ledger prune --all-tenants` prunes a store the configuration no longer names as its
ledger: an entry older than `keepFor` goes only once the database holds what it records or nothing
can apply it, whatever the row says, so one that landed below the row stays for `bounda
forget-ledger stranded` to list. Each prune that removes an entry is recorded as
`pruneForgetLedger`, `named` `false` and `former` `true`. Without `keepFor`, as with no ledger in
force, former ledgers are kept, like the ledger in force, until the tenant is forgotten.

A store that held a tenant's entries is read by a reconciliation only while the tenant's own
configuration names it, as its ledger or among its `formerForgetLedgers`: one another
configuration names, as a tenant that moved between configurations leaves its entries in, is
reached by the commands that walk the project and cleared when the tenant is forgotten, but no
reconciliation reads it. Name every store a tenant's entries were kept in among that tenant's
`formerForgetLedgers`.

A former ledger that is the ledger in force, or an adapter pointed at the storage's own database,
fails the configuration with `ConfigurationError`. Every command that walks the stores reaches it
as a store the configuration no longer names as its ledger: `bounda forget-ledger prune
--all-tenants` prunes it past each tenant's `keepFor`, an entry going only once the database holds
what it records or nothing can apply it, whatever the row says, and fails while it holds an entry
no app applies, one from before where the reconciliation reads that store, which `bounda
forget-ledger stranded` lists and `bounda forget-ledger apply` applies again (see [Keeping the
ledger short](#keeping-the-ledger-short)), with no ledger in force too, where nothing records an
application: a copy taken before it, restored, lacks it again, so apply again what `stranded` lists
after such a restore. A former ledger that cannot be
opened is named on stderr and leaves the rest to go on, as does every other walk, `bounda
tenant-key status` included. `listForgetLedgerTenants` says, of each store that holds a tenant's
entries, which tenants name it among `formerForgetLedgers`, in `former`: a former ledger that no
longer appears among `stores` holds nobody's entries, and can leave the configuration; one that
cannot list its tenants, as a keeper, stays until no backup older than the move is
restorable. When a tenant is
[forgotten](/personal-data/forgetting-a-tenant/), the disclosures a former ledger holds that the database lost are
recorded again, so their recipients are told, and once every recipient is told the tenant's
entries there, and its marks with them, are cleared, behind its fence, as in the ledger in force. A
keeper left behind goes on removing entries past `keepFor` on its own alarm.

A store no configuration names, in force or former, is not reached at all: keep it among
`formerForgetLedgers` until it holds nothing, or until no backup older than the move is restorable
and you clear it by hand.

## Forgetting again by hand

The CLI applies forgettings again by hand, for what the ledger no longer holds, as when restoring
a backup older than `keepFor`, whose entries it pruned. Before restoring, while the old database can still be read, or regularly, as part of
the backups, save who was forgotten since the copy you will restore was taken:

```bash
bounda forgotten --since 2026-11-01T03:00:00Z > forgotten.jsonl
```

Then, once the copy is back:

```bash
bounda forget --from forgotten.jsonl
```

`bounda forgotten` prints one line of JSON per forgetting, the entry a ledger would hold, reading
the event store without starting the app; `bounda forget --from` commits again each forgetting
listed, of the categories it asked for or of the person as a whole, under its own id, time and
reason, as a reconciliation would: unless the database holds it, and only while the person holds a
key in force it covers and names. It records each in the ledger first, as the record of its
application, made now, so a backup taken before then, restored, forgets the person again at its
next reconciliation, and forgets no one the ledger does not take. A
line may also be a bare person's id, for a list kept some other way, which is forgotten as a whole,
as a request, whenever the person holds a key: list only those forgotten after the copy was taken.
`--actor <id>` names who does it on each `PersonalDataForgotten` it appends.
`app.forgetAgain(entries, { actor })` is the same in code, each entry with its `categories`.
Without a backup in play, `bounda forget <person>` forgets a person from the command line, `--category`
naming the categories alone, and `bounda personal-data export <person>` prints their data: see
the [CLI](/reference/cli/#bounda-personal-data-export-and-bounda-forget-person).
