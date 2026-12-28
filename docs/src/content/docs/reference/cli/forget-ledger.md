---
title: The forget ledger
description: Prune the ledger, apply by hand what no app applies, and forget again whoever a backup brought back.
---

The app [looks after its ledger](/personal-data/forget-ledger/) on its own. These are for what it
cannot do: a tenant whose app does not run, a backup older than the ledger keeps, a ledger that moved.
[Keeping the forget ledger](/personal-data/ledger-upkeep/) says when you need each.

## `bounda forgotten`

Lists every person forgotten since a date or a position of the stream, one line of JSON each, for
`bounda forget --from`. Run it on the database before you restore it, or regularly, next to the
backups.

```bash
bounda forgotten --since 2026-11-01T03:00:00Z > forgotten.jsonl
bounda forgotten --since 18250 > forgotten.jsonl
```

Each line is the entry a ledger would hold:

```
{"personId":…,"eventId":…,"forgottenAt":…,"reason":…,"fingerprints":[…],"actor":…,"categories":…,"outcome":…}
```

| Field | Note |
| --- | --- |
| `categories` | The categories the forgetting asked for, or `null` for a person forgotten as a whole |
| `fingerprints` | Missing for a forgetting recorded before Bounda 0.4.0 |
| `actor` | Missing for a forgetting asked by nobody named |
| `outcome` | The categories it forgot and those it left something kept of, which `bounda forget --from` does again. Missing for a forgetting recorded before the two were told apart |

The count goes to standard error, so standard output is the list alone.

| Flag | What it does |
| --- | --- |
| `--since <date\|position>` | Required. A date, such as `2026-11-01` or `2026-11-01T03:00:00Z`, compared with each event's time, which reads the whole stream. Or a position, a whole number, to read after |

Takes the [project flags](/reference/cli/shared/#project-flags). It opens the project's storage and
reads its event store, without starting the app, so a forget ledger that is down does not stop it.

| Exit code | When |
| --- | --- |
| `0` | Listed |
| `1` | The command line is wrong |
| `2` | The project could not be loaded, or the event store could not be read |

**On Cloudflare** it exits with `2`, and no call from a Worker does this.

## `bounda forget --from`

Forgets again everyone on a list, after a restore from a backup older than the ledger's `keepFor`
([Forgetting again by hand](/personal-data/ledger-upkeep/#forgetting-again-by-hand)).

```bash
bounda forget --from forgotten.jsonl --actor ops-ana
```

```
forgot again c-42
forgot again 1 of 3 listed; the rest hold no key the line names, or this store holds their forgetting
```

A line is one of these, and blank lines are skipped:

| Line | What it does |
| --- | --- |
| What `bounda forgotten` printed | Commits that forgetting again, of the categories it asked for or of the person as a whole, under its own id, time and reason. Not when the database holds it, and only while the person holds a key in force the line covers and names. Its `actor`, when it has one, wins over `--actor` |
| A person's id alone | Forgets the person as a whole, as a request, whenever they hold a key |

**Running it again** is safe for what `bounda forgotten` printed. A bare id forgets again whoever came
back since, so list only those forgotten after the copy was taken. As a reconciliation would:

1. It reconciles the forget ledger first, as `bounda forget-ledger apply` does.
2. It records each forgetting in the ledger before it commits it, as an entry made now. The
   reconciliation of a copy taken before then reads that entry and forgets the person again.
3. It forgets no one the ledger does not record.

It refuses the whole list, and forgets nobody:

- for a line that is neither a person's id nor an entry;
- for a line that records a change of restrictions, a redaction, a disclosure or an application by
  hand, as a forget ledger keeps one: [`bounda forget-ledger apply`](#bounda-forget-ledger-apply)
  applies those;
- for a line with a field, or a change of restrictions, this version of Bounda does not know. It names
  the line and the field: only the newer code that wrote it applies it.

| Flag | What it does |
| --- | --- |
| `--from <file>` | The list. Not with a person, `--category` or `--objection`: each line says what it asked for |

Takes the [project flags](/reference/cli/shared/#project-flags) and
[`--actor`](/reference/cli/shared/#who-runs-a-command).

| Exit code | When |
| --- | --- |
| `0` | Done, however many were left to forget |
| `1` | The command line is wrong, or names both a person and `--from`, or neither |
| `2` | The project could not be loaded, the forget failed, or the file could not be read or was refused |

**On Cloudflare** it exits with `2`, and no call from a Worker does this.

## `bounda forget-ledger prune`

Removes the entries older than `keepFor` from a SQL ledger, for tenants whose apps do not run. An app
that runs [prunes its own](/personal-data/ledger-upkeep/#keeping-the-ledger-short). Run it on a
schedule, from the project's root, beside the running instances if there are any.

```bash
bounda forget-ledger prune --all-tenants
```

```
acme: removed 12 entries before 2026-10-26T03:00:00.000Z
globex: removed 0 entries before 2026-09-14T08:12:40.511Z; kept from then on those older than keepFor its database has not applied: an app of the tenant applies them when it starts
initech: removed 1 entry before 2026-10-26T03:00:00.000Z from a store its configuration no longer names
```

| Flag | What it does |
| --- | --- |
| `--all-tenants` | Every tenant, in [every store that holds their entries](#which-tenants-and-stores-it-reaches), each through its own configuration |

Takes the [project flags](/reference/cli/shared/#project-flags), where `--tenant` names the tenant to
prune, and `--actor`. The access log records each prune of a tenant in a store as
[`pruneForgetLedger`](/personal-data/access-log-changes/), with how many
entries it removed, refused or failed ones included.

| Exit code | When |
| --- | --- |
| `0` | Done |
| `1` | The command line is wrong |
| `2` | [Refused](#what-it-refuses), a tenant could not be listed or pruned, or a store keeps an [entry no app applies](#an-entry-no-app-applies) |

**On Cloudflare** it exits with `2`: the tenant's object prunes its own ledger.

### What it removes

An entry older than `keepFor` goes once the tenant's database no longer needs it:

- the database's reconciliation has read past it, in the order the ledger took them. One that landed
  late stays until it is read;
- or the database holds the forgetting, the change of restrictions, the redaction or the disclosure it
  records;
- or nothing can apply it any more: an intention whose commit never happened, or a commit the database
  lacks that was written by the time of the latest restore it counted.

**What nothing can apply** is decided with the registry, as the
[reconciliation decides it](/personal-data/forget-ledger/#what-the-runtime-does-with-it): the database
stands where the intention was written or further, and

| Entry | It can no longer apply when |
| --- | --- |
| A forgetting | The person holds no key it covers and names, as the app's categories read them |
| A forgetting for inactivity | The retention would not have forgotten them when it was made, by the activity the database holds |
| A lift of restrictions, or its announcement | The ledger never read its commit, which nothing makes again |
| A redaction | No field it names holds a value the person's keys still open |

**What stops it.** It stops at the oldest entry past `keepFor` the database has yet to apply, and keeps
it and every later one. A copy restored while the app was stopped lacks such an entry, so it is still
forgotten again at its next start. Run the prune again after that.

A forgotten tenant's ledger is pruned past `keepFor` alone, as its app does. The command opens a
tenant's database through the tenant's keys, as an app does, only when an entry older than `keepFor`
is there, and creates no table in a database without them.

### Which tenants and stores it reaches

With `--all-tenants` it starts from `--tenant`, or `default`, and from the tenants the `tenants` export
of `bounda.config.ts` names. From each it takes the tenants that its ledger, its former ledgers and its
tenant key store list, until none is new.

- **Each store is visited once**, and every tenant it holds is pruned in that visit. Two adapters of one
  kind with the same options are one store, and so are ledgers that give one `storeId`, as an adapter's
  do. A configuration that defines its ledger anew for each tenant over one database is visited once.
- **A store the configuration no longer names as its ledger** is pruned too, whether it is among
  [`formerForgetLedgers`](/personal-data/moving-the-ledger/) or not. There an entry goes
  only once the database holds what it records or nothing can apply it, whatever its reconciliation
  read of that store or of its own ledger.
- **A store a tenant's own definition does not open for it**, as one that picks a store by tenant holds
  after the tenant moved, is reached through the ledger of the tenant whose configuration opened it,
  by its `forTenant`. Only that tenant's entries are pruned there, never another's.

### An entry no app applies

A store the configuration no longer names may keep an entry something would still apply and no app
reads. The command names the tenant on standard error and fails until you apply it again with
[`bounda forget-ledger apply`](#bounda-forget-ledger-apply). An entry is one of these when both are
true:

- the ledger the configuration names lacks it, or holds it only where its reconciliation has read past;
- the store holds it from before where the reconciliation reads that store, or, when the configuration
  does not name the store among `formerForgetLedgers`, at all.

### What it refuses

- a configuration without `runtime.personalData.forgetLedger`, or without its `keepFor`;
- a ledger that expires its entries on its own, as the keeper does;
- a storage only its host opens, as a Durable Object's;
- a tenant's database that the tenant's app would refuse at start, since it judges what to prune by the
  categories and marks that database recorded: one holding events this code does not
  [account for](/guides/what-a-start-refuses/), or a personal-data category the code
  neither declares nor [retires](/personal-data/changing-the-declaration/#retiring-a-category);
- with `--all-tenants`, a ledger of your own without `tenants`, and a `tenants` export that is not a
  list of tenant names.

With `--all-tenants`, a tenant it cannot prune is named on standard error and the rest are pruned: one
whose configuration or stores cannot be read, or whose entries sit in a store whose ledger cannot open
it for them, a ledger of your own without `forTenant`.

## `bounda forget-ledger stranded`

Lists the entries of a tenant [no app applies](#an-entry-no-app-applies), one line of JSON each, for
`bounda forget-ledger apply`. `bounda forget-ledger prune --all-tenants` names the tenants that have
some.

```bash
bounda forget-ledger stranded --tenant acme > stranded.jsonl
```

```
{"tenant":"acme","personId":…,"eventId":…,…}
```

- Each line is the entry as a forget ledger keeps it, with its tenant. Its events are named by the types
  they have now, even for one recorded before a type was
  [renamed](/guides/renaming-events/#renaming-an-event-type). An `appliedAgain` comes with its
  `committed` when the ledger read the entry it names committed.
- The count goes to standard error, so standard output is the list alone: `2 entries of acme no app
  applies`.

It lists every entry of the tenant that its database lacks, that something would still apply, decided
[as the prune decides it](#what-it-removes), and that no reconciliation reads:

| Where the entry is | It is listed unless |
| --- | --- |
| A store the configuration no longer names as its ledger, a former one included | The ledger it names holds it, or the record of its application by hand, where its reconciliation reads. Or the store is among `formerForgetLedgers` and holds it where the reconciliation reads that store |
| The ledger the configuration names, from before where the reconciliation reads | A record of its application sits where the reconciliation reads |

It reaches the stores [as `--all-tenants` does](#which-tenants-and-stores-it-reaches), from the tenant,
the default tenant and those the `tenants` export names. A forgetting for inactivity is left to the
retention.

Takes the [project flags](/reference/cli/shared/#project-flags).

| Exit code | When |
| --- | --- |
| `0` | Listed |
| `1` | The command line is wrong |
| `2` | The project could not be loaded or was refused, the listing failed, a tenant's stores could not be listed, or a store could not be opened for the tenant, so a store only it names may hold more |

It refuses a configuration without `forgetLedger` or `formerForgetLedgers`, a storage only its host
opens, and a tenant's database [as the prune does](#what-it-refuses).

**On Cloudflare** it exits with `2`: the tenant's object applies its own ledger.

## `bounda forget-ledger apply`

Applies again each entry on a list, as the reconciliation applies it: a forgetting, a change of
restrictions, a redaction or a disclosure, under its own id and time.

```bash
bounda forget-ledger apply --tenant acme --from stranded.jsonl --actor ops-ana
```

```
applied again: the forgetting 019a3f2c-… of c-42
held already: the restriction 019a3f2d-… of c-42
left to the reconciliation, which reads it in the ledger: the forgetting 019a3f30-… of c-7
refused, nothing of it applies to the database as it stands: the redaction 019a3f31-… of c-9
applied again 1 of 4 listed; 1 held already, 1 left to the reconciliation, 1 refused as applying nothing
```

| Answer | Means |
| --- | --- |
| `applied again` | Committed now |
| `held already` | The database holds it, so the same list applies again safely |
| `left to the reconciliation` | The ledger the configuration names holds it where its reconciliation reads, which also counts the restore its loss tells. Or it is a lift, or its announcement, whose application stopped after its record and before its commit: the reconciliation commits it once the record is older than `FORGET_LEDGER_GRACE_MS` |
| `refused` | Nothing applies it any more, [as below](#what-apply-refuses) |

| Flag | What it does |
| --- | --- |
| `--from <file>` | Required. What `bounda forget-ledger stranded` printed |

Takes the [project flags](/reference/cli/shared/#project-flags), and `--actor`, which each event
appended names, unless the entry names who asked for it, and the access log always does.

| Exit code | When |
| --- | --- |
| `0` | Done |
| `1` | The command line is wrong |
| `2` | The project could not be loaded or was refused, the apply failed, or the file could not be read or was refused, when nothing is applied |

**On Cloudflare** it exits with `2`, and no call from a Worker does this: name every store a ledger moved
from among [`formerForgetLedgers`](/personal-data/moving-the-ledger/), whose entries the
object's reconciliation applies.

### How it applies them

1. It boots the tenant's app, which first reconciles the ledger the configuration names, as at any
   start. What the reconciliation applies, and the restore that tells, is its own.
2. It applies each line in the order given, decided by the checks of the reconciliation in the
   transaction that applies it.
3. Before each one commits, the ledger takes the record of its application: an entry made now, under an
   id of its own, that names the one applied in `appliedAgain`, whatever kind it is.

**A restriction the ledger only knows as it was asked**, with `committed: false` or a line that stands
for it without naming it read committed, is applied after the rest, as the reconciliation applies it,
and printed in its place.

**The order matters**, which is why one command takes every kind: a restriction applied again calls off
the lifts announced it finds on its ground that do not name it. Nothing tells that order across two
files. Apply the lifts announced before such a restriction, or put both in one file.

**A ledger that does not take a record** fails the command once the entries before it are applied. Run
it again when the ledger is back. Without a ledger, which only an app that declares no personal data
runs, each entry is applied with nothing to record it in, as `bounda forget --from` does.

**Older copies of the database** need nothing by hand. A copy taken between an entry's time and when it
was applied again lacks it, and its cursor has read past the entry's time, but not past the record's.
Restored, its reconciliation reads the record and applies the entry again, as it applies any entry a
restore lost. The prune keeps the record `keepFor` from when it was made, so a `keepFor` at least as
long as the oldest backup kept covers every copy taken before it.

### What `apply` refuses

An entry that nothing applies any more:

- a forgetting of a person who holds no key it names;
- a change of restrictions a later one followed;
- a redaction whose fields open for no one;
- a disclosure whose category was forgotten since;
- a redaction its transaction refused, and that withdrawal, when the withdrawal is in the file, in the
  ledger the configuration names or in a store it names before it.

A whole file, applying nothing:

- one it cannot read, or with a line that is not a forget ledger's entry;
- one with a line of another tenant than the one it serves;
- one whose change of restrictions names what it calls off, lifts or replaces other than as a ledger
  keeps it. A line that lacks those lists, as one written before changes named them, is applied as the
  reconciliation applies such an entry
  ([restrictions and restores](/personal-data/restrictions-and-restores/));
- one with a line that holds a field, or a change of restrictions of a type, this version of Bounda does
  not know. It names the line and the field, and never reads it as another kind: only the newer code
  that wrote it applies it.

It also refuses a storage only its host opens.
