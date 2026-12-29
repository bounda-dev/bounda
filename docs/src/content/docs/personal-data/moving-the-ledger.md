---
title: Moving the forget ledger
description: Change the store the ledger lives in, keep reading the one it left, and apply what no app reads any more.
---

Moving the [forget ledger](/personal-data/forget-ledger/) means naming another store as
`forgetLedger.store`. The store it left keeps what it held: the ids of the persons forgotten,
restricted, redacted and disclosed to. Once no configuration names that store, nothing reaches it.
So name it in `formerForgetLedgers`, beside the one in force:

```ts
forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger-v2.db" }), keepFor: "35d" },
formerForgetLedgers: [sqlite({ path: "./ledger/forget-ledger.db" })],
```

You do not copy the entries to the new store. The app reads both, and an entry read in both is
applied once. A copy of the database taken before the move, or before a forgetting only the old
store holds, is forgotten again with nothing to run by hand.

**Name every store a tenant's entries were kept in**, in that tenant's own configuration. A store
that only another configuration names, as a tenant that moved between configurations leaves its
entries in, is read by no reconciliation of the tenant. The commands that walk the project reach it,
and it is cleared when the tenant is forgotten.

A former ledger that is the ledger in force, or an adapter pointed at the storage's own database, is
refused with `ConfigurationError`.

## What the app does with a former ledger

| When | What it does |
| --- | --- |
| At the start, at each periodic round and wherever it finds a [restore](/personal-data/restores/) | Reads it beside the ledger in force, and commits what the database lacks. A committed entry the database lacks tells a restore, counted once though the ledger in force holds a copy of it |
| After a periodic round, with `keepFor` | [Prunes it](#how-it-is-pruned) |
| When the tenant is [frozen](/personal-data/freezing-a-tenant/) | Applies every entry the database lacks first, so it has to be readable |
| When the tenant is [forgotten](/personal-data/forgetting-a-tenant/) | Records again the disclosures it holds that the database lost, so their recipients are told. Once every recipient is told, it clears the tenant's entries and marks there, behind its fence, as in the ledger in force |

The app opens each former ledger when its reconciliation first reads it, at the start, and keeps it
open until it stops.

**With no ledger in force.** A configuration may name former ledgers alone, in an app that declares
no personal data. The reconciliation reads them with the defaults of `forgetLedger`, and nothing is
pruned.

## When one does not answer

A former ledger that cannot be opened or read fails the reconciliation, once the others are read.
The reconciliation is then held and tried again, as for a [ledger in force that does not
answer](/personal-data/forget-ledger/#when-the-ledger-does-not-answer).

| Until it answers | What happens |
| --- | --- |
| A start | Fails |
| Freezing a tenant | Fails |
| A restriction the ledger knows only as it was asked | Is not committed by the reconciliation |
| A lift come due, of any person | Waits, spending none of its attempts, and is applied once the store answers |
| `unrestrict` | Rejects |

No lift commits because whether the store holds anything of a person is known only by reading it
([restrictions and restores](/personal-data/restrictions-and-restores/)).

### A store that will not answer again

Take it out of `formerForgetLedgers`, or the lifts come due wait for it for good. The next
reconciliation then commits those restrictions, and the waiting lifts are applied. What only that
store held is lost with it:

- a copy restored from before those entries lacks them;
- a restriction committed without them calls off none of the lifts announced there.

If it does answer later, name it again and the store gives its entries back. A lift announced there
then stands beside the restriction that had called it off.

## How it is pruned

After the ledger in force, the periodic round prunes each former ledger that prunes, SQLite, libSQL,
PostgreSQL or a keeper, past the `keepFor` of the ledger in force.

- **An entry goes only once the database holds what it records, or nothing can apply it**, whatever
  the reconciliation read. So one that landed below where the reconciliation reads stays, for
  [`bounda forget-ledger stranded`](#entries-no-app-applies) to list.
- **Each prune that removes an entry** is recorded in the [access
  log](/personal-data/access-log-changes/) as `pruneForgetLedger`,
  `named` `false` and `former` `true`.
- **Without `keepFor`**, as with no ledger in force, former ledgers are kept until the tenant is
  forgotten.
- **A keeper left behind** goes on removing entries past `keepFor` on its own alarm. It is opened
  with the `keepFor` of the ledger in force, and without one keeps its entries until the tenant is
  forgotten.

For tenants whose app does not run,
[`bounda forget-ledger prune --all-tenants`](/personal-data/ledger-upkeep/#a-tenant-whose-app-does-not-run)
prunes it the same way, past each tenant's `keepFor`.

## When a store can leave the configuration

- **Once it holds nobody's entries.** `listForgetLedgerTenants` lists the `stores` that hold a
  tenant's entries, and which tenants name each among `formerForgetLedgers`, in `former`. A former
  ledger that is no longer among `stores` is empty.
- **One that cannot list its tenants**, as a keeper, stays until no backup older than the move can
  be restored.

A store no configuration names, in force or former, is not reached at all. Keep it among
`formerForgetLedgers` until it holds nothing, or until no backup older than the move can be restored
and you clear it by hand.

## Entries no app applies

A store may hold an entry that the database lacks, that something would still apply, and that no
reconciliation reads:

- in a store the tenant's configuration does not name and another tenant's does;
- in a former ledger, or in the one in force, from before where the reconciliation reads that store.

`bounda forget-ledger prune --all-tenants` finds those older than `keepFor`, in the stores the
ledger left. It names the tenant on standard error and fails until you apply them again, after which
the next prune removes them. List the tenant's entries no app applies, and apply the list:

```bash
bounda forget-ledger stranded --tenant acme > stranded.jsonl
bounda forget-ledger apply --tenant acme --from stranded.jsonl --actor ops-ana
```

[`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded) reads
every store `--all-tenants` reaches. It lists no entry that the ledger in force holds where its
reconciliation reads, nor one whose application by hand is recorded there. A forgetting for
inactivity is left to the retention, which decides it again on its own.

[`bounda forget-ledger apply`](/reference/cli/forget-ledger/#bounda-forget-ledger-apply) applies
each line again, a forgetting, a change of restrictions, a redaction or a disclosure, under its own
id and time:

- **In the order given**, which matters: a restriction applied again calls off the lifts announced
  it finds on its ground that do not name it. Nothing tells that order across two commands, so apply
  the lifts announced before such a restriction, or put both in one list. The restrictions the
  ledger would know only as they were asked are applied after the rest, as the reconciliation would.
- **After a reconciliation** of the ledger in force, so the restore that tells is counted.
- **Only once the ledger takes the record** of each application.
- **For the tenant it serves**: it applies no line of another.
- **Twice safely.** An entry the database holds is `held`.
- `--actor` names who does it in each event appended, unless the entry names who asked, and always in
  the access log.

What becomes of each line is in [the command's
reference](/reference/cli/forget-ledger/#bounda-forget-ledger-apply). In code,
`listStrandedForgetLedgerEntries` and `app.applyAgain(entries, { actor })` do the same.

### An entry it leaves to the reconciliation

- **One the ledger in force holds where its reconciliation reads.** What the reconciliation applies
  of an entry the database lost tells it a restore.
- **A lift, or its announcement, whose application stopped** after its record and before its commit.
  The record names it read committed, and the reconciliation commits it from there once the record
  is older than `FORGET_LEDGER_GRACE_MS`.
- **A redaction that applies none of its fields** while an instance of the previous code runs, as a
  [correction](/personal-data/correcting/) of an event stored in an older shape may. Its record
  waits in the ledger until that instance stops or, for a field it names as only that shape holds
  it, until the backfill writes the event in its current shape.

An entry nothing applies any more is refused.

### Backups older than the application

A backup taken between an entry's time and when it was applied again lacks it, and its cursor read
past the entry's time. Restored, its reconciliation reads the record of the application, made after,
and applies the entry again. It counts the restore that tells, as for any entry, with nothing to run
by hand.

- **The record is pruned `keepFor` after it was made**, so a `keepFor` as long as the backups kept
  covers every one taken before it.
- **With no ledger in force**, nothing records an application. After restoring a copy taken before
  it, apply again what `stranded` lists.

## How it works

- The app reads a former ledger as it reads the one in force: in the order the ledger took its
  writes, from the row the database keeps of where it last read that store. A copy restored brings
  that row back as it held it ([how the runtime reads the
  ledger](/personal-data/forget-ledger/#how-it-works)).
- It reads them together, each entry in the turn its ledger took it. So what someone asked for before
  a move is applied before what they asked for after it, a move back included. The clock of each
  store tells that turn: keep them in step, as a store minutes behind the one it replaces may
  have a forgetting applied before the disclosures it should name.
- A store the configuration names for the first time is read from its first entry.
- `bounda forget-ledger stranded` reaches a store that a tenant's own definition does not open for
  it through [another tenant's ledger](/personal-data/ledger-upkeep/#a-store-for-each-tenant).
- Every command that walks the stores reaches a former ledger as a store the configuration no longer
  names as its ledger. One that cannot be opened is named on standard error, and the rest go on.
  That holds for the other walks too, `bounda tenant-key status` included.
