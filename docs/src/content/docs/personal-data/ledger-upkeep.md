---
title: Keeping the forget ledger
description: How long an entry stays, how to prune the ledger of an app that does not run, and how to forget again by hand.
---

The [forget ledger](/personal-data/forget-ledger/) looks after itself while the app runs. What you
decide is how long it keeps an entry. Beyond that, two cases need you: a tenant whose app does not
run, and a backup older than the ledger keeps. To change the store it lives in, see [moving the
ledger](/personal-data/moving-the-ledger/).

## Keeping the ledger short

The ledger only matters for backups you can still restore. Set `keepFor` a little longer than your
oldest restorable backup, and older entries are removed:

```ts
forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }), keepFor: "35d" },
```

- **When you keep backups longer, raise it first.** A backup older than `keepFor` brings back whom
  the removed entries named.
- **Without it**, entries stay until their tenant is
  [forgotten](/personal-data/forgetting-a-tenant/). They hold ids, times and fingerprints only, but
  still the ids of people who asked to be forgotten.

Who removes them:

| The ledger | Pruned by |
| --- | --- |
| In a SQL database | The instance that takes a periodic round, after it. Only while an app of the tenant [runs](#a-tenant-whose-app-does-not-run) |
| In a keeper | The same, and the keeper itself, on its alarm |
| Of your own, without `prune` | [The ledger, which erases each entry on its own](#a-ledger-that-erases-entries-on-its-own) |

### What a prune removes

An entry older than `keepFor` goes once the tenant's database no longer needs it:

- in the ledger in force, the database's reconciliation has read past it, in the order the ledger took
  its writes. One that landed late stays until it is read;
- or the database holds what it records;
- or [nothing can apply it any more](/reference/cli/forget-ledger/#what-it-removes), such as an
  intention whose commit never happened and whose person no longer holds the key it names.

The app does not append a forgetting already older than `keepFor`. A keeper's own prune, on its alarm,
goes by age alone ([what the app does about it](#a-ledger-that-erases-entries-on-its-own)).

### What a prune keeps

- **An entry the database has yet to apply**, and every one after it. The app keeps the oldest entry
  its round left to apply later, as a [redaction that waits](/personal-data/correcting/). The
  command keeps what a copy restored while the app was stopped lacks, so the copy is forgotten again
  at its next start, and says when it kept one. The next prune after that removes it.
- **An entry that tells a restore**, in a store the ledger moved from: a committed one the database
  lacks, written after the latest restore the database counted, stays there though nothing applies
  it any more. Its keys may have been destroyed by an earlier one applied again. The command says
  nothing of it.

A forgotten tenant's ledger is pruned past `keepFor` alone, as its app does.

### In the access log

| Who prunes | Recorded in the [access log](/personal-data/access-log-changes/) |
| --- | --- |
| `bounda forget-ledger prune` | Each prune, as `pruneForgetLedger`, with how many entries it removed and the `--actor` who ran it |
| The app, or the keeper | The same, only when it removed an entry. The app also records a prune that failed |
| A ledger that erases entries on its own | Each entry as it is written, with when it goes, as `expireForgetLedger`, since no code runs when it does |

## A tenant whose app does not run

A SQL ledger is pruned by an app of its tenant that runs. When none does, prune it from the
project's root, on a schedule as the backups run:

```bash
bounda forget-ledger prune --all-tenants
```

That covers a stopped app, one that starts only now and then, and a forgotten tenant whose
recipients are not all told. It runs safely beside the tenant's running instances.

`--tenant` names one tenant. `--all-tenants` prunes every tenant whose entries a ledger's store the
configuration names holds, each through its own configuration. It starts from `--tenant`, or the
default tenant, and lists that tenant's ledgers and its tenant key store. It does the same for every
tenant they name, until none is new, and reads each store once. [The command's
reference](/reference/cli/forget-ledger/#bounda-forget-ledger-prune) has its output, what it refuses
and its exit codes.

- **A tenant it cannot read** is named on standard error, and the others are pruned: one whose
  configuration or stores cannot be read, or whose entries sit in a store whose ledger gives no
  `forTenant`.
- **Each store is opened as an app opens it**, which creates its table where it is missing.
- **The registry is loaded**, the one `bounda generate` writes, since what nothing can apply any
  more is decided as the app's reconciliation decides it.
- **A store the configuration no longer names as its ledger** is pruned too, and fails the command
  while it holds [entries no app applies](/personal-data/moving-the-ledger/#entries-no-app-applies).

In code, `pruneTenantForgetLedger` and `listForgetLedgerTenants` from `@bounda-dev/core` do the
same, with `projectConfig`, `registry` and `tenants()` from `loadProject` ([pruning every tenant's
ledger](/reference/cli/in-code/#prune-every-tenants-ledger)).

### A store for each tenant

A configuration that is a function of the tenant may give each tenant a ledger of its own.
`--all-tenants` finds them through the tenant key store they share. When each tenant has both stores
of its own, no store lists the others: name the tenants in a `tenants` export of `bounda.config.ts`,
a list or a function that resolves to one.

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

Which definitions are one store, visited once, with every tenant it holds pruned in that visit:

| Definitions | Are |
| --- | --- |
| Two adapters of one kind with the same options | One store |
| Ledgers that give one `storeId`, as an adapter's ledger does, even when the configuration defines its ledger anew for each tenant | One store |
| A ledger of your own without `storeId` | A store for each definition, pruned for every tenant it holds. Define it outside the function, or give it a `storeId`, or each tenant makes another store of it |

A tenant that moved may leave entries in a store that its definition now opens for another tenant
only. The prune reaches them through that tenant's ledger, and prunes them for the one that moved
alone. For that, a definition that opens another store depending on the tenant gives its ledgers a
[`storeId` and a `forTenant`](/personal-data/ledger-entries/#what-it-has-to-do).

## Forgetting again by hand

A backup older than `keepFor` brings back persons whose entries were pruned. The CLI forgets them
again from a list.

1. Before restoring, while the old database can still be read, save who was forgotten since the copy
   was taken. Or save it regularly, as part of the backups:

   ```bash
   bounda forgotten --since 2026-11-01T03:00:00Z > forgotten.jsonl
   ```

2. Once the copy is back, forget them again:

   ```bash
   bounda forget --from forgotten.jsonl
   ```

[`bounda forgotten`](/reference/cli/forget-ledger/#bounda-forgotten) prints one line of JSON per
forgetting, the entry a ledger would hold, and reads the event store without starting the app.
[`bounda forget --from`](/reference/cli/forget-ledger/#bounda-forget---from) commits each one again
as a reconciliation would:

- It forgets the categories the forgetting asked for, or the person as a whole, under its own id,
  time and reason.
- It skips one the database holds, and one whose person holds no key in force it covers and names.
- It records each in the ledger first, as the record of its application, made now. So a backup taken
  before then, restored, forgets the person again at its next reconciliation. It forgets no one the
  ledger does not take.
- `--actor <id>` names who does it on each `PersonalDataForgotten` it appends, unless the entry
  names who asked.

**A list of your own** may hold a bare person's id on a line. That person is forgotten as a whole,
as a request, whenever they hold a key. List only those forgotten after the copy was taken.

In code, `app.forgetAgain(entries, { actor })` does the same, each entry with its `categories`.

With no backup in play, [`bounda forget <person>`](/reference/cli/person/) forgets a person from the
command line, `--category` naming the categories alone, and
[`bounda personal-data export <person>`](/reference/cli/person/#bounda-personal-data-export) prints
their data.

## A ledger that erases entries on its own

A ledger of your own without `prune` expires each entry instead, `keepFor` after its forgetting. It
never lets one go before an entry of an earlier time, so the withdrawal of a [refused
redaction](/personal-data/correcting/), a millisecond after its intention, outlives it.

Such a ledger, or a keeper on its alarm, removes an entry once it is old enough, though the app
still has to apply it. So the app copies what waits:

- **When.** A round that leaves an entry to apply later copies it once the entry is half of
  `keepFor` old, or `keepFor` less `reconcileEvery` when that comes sooner, so the round after still
  finds it. Once the latest copy is that old, it copies that one again.
- **What.** The copy has a new id and its own time, and names the entry in
  [`appliedAgain`](/personal-data/ledger-entries/#an-entry-that-stands-for-another). Every
  reconciliation, the prunes and `bounda forget-ledger stranded` read it as that entry, and
  `status().forgetLedger` counts the two once.
- **Until when.** One copy stands for the entry until code that can apply it runs.

A ledger of your own that wakes an app that sleeps does it by that age, which `forgetLedgerCarryAge`
from `@bounda-dev/core/adapter` gives. The keeper does ([the forget ledger on
Cloudflare](/adapters/cloudflare/keys/#the-forget-ledger)).

**What is lost while the ledger in force cannot be read on.** Copies are made there, so the round
makes none, and never copies an entry again while its copy is young. Until it can read on, a ledger
that erases entries on its own lets each one left go once it is `keepFor` old. A restriction known
only as it was asked is among them, and then never commits.

### What a failed round copies

- A round fails on an entry only newer code can read, as code rolled back to an earlier release
  does. It copies that entry the same way, and every entry it reads after it that the database does
  not hold, without reading their events.
- It reads on from where it stopped only to find the latest copy of each entry it left.
- Any round also copies the restrictions the ledger knows only as they were asked, which it leaves
  to the next ([restrictions and restores](/personal-data/restrictions-and-restores/)).
- A former ledger it cannot read on holds only copies made while it was in force, and costs one copy
  more at most.

### What a copy tells

- A copy is an intention, so it tells no restore.
- It names in `appliedAgain`, with `committed: true`, an entry the ledger read committed. So a lift,
  or an announcement of one, that the ledger read committed is still committed again from its copy
  once that entry is gone.
