---
title: The forget ledger
description: The list of who was forgotten, kept apart from the database, so a restored backup forgets them again.
---

The forget ledger is a list, kept outside the database, of everyone the app forgot. You need one as
soon as your app declares personal data, because of backups: restoring a copy taken before someone
was forgotten brings their key back, and with it their data. The only record that they were
forgotten was in the database the copy replaced.

The ICO's guidance for backups is to put them beyond use while they exist and, when one is restored,
to apply the erasures again. The ledger is how Bounda does the second part. It also keeps every
change of a person's [restrictions](/personal-data/restrictions-and-restores/), every
[redaction](/personal-data/correcting/) and whom their data was
[disclosed](/personal-data/recipients-over-time/#disclosures-and-restores) to, with the recipients [each
port was declared with](/personal-data/recipients-over-time/#who-is-presumed-after-a-restore). [What the ledger
records](/personal-data/ledger-entries/) lists the fields.

## Declaring it

Give it a store that a restore of the database does not touch:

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

| Where the app runs | A store for the ledger |
| --- | --- |
| One machine | `sqlite({ path })`, a file on another disk or volume |
| A server deployment of several instances | `postgresql({ url })` on another server, or a schema of the same server backed up apart. The instances share one ledger, which a file on one host is not |
| Cloudflare | [The tenant's keeper](#on-cloudflare) |
| Anywhere else | [A ledger of your own](/personal-data/ledger-entries/#a-ledger-of-your-own) |

- **Any adapter works**, pointed at another database. It creates [its
  tables](/reference/configuration/personal-data/#the-tables-it-creates) there on first use, with
  the adapter's `tablePrefix`, and `bounda_migrations`, which versions them ([what an adapter
  creates](/adapters/tables/#what-an-adapter-creates)).
- **The storage's own database is refused.** A restore would roll the ledger back with it, so the
  start fails with a `ConfigurationError`. It does not notice the same database under another host
  name or path: check that yourself.
- **Tenants can share one ledger.** Its table keeps each tenant's entries apart.
- **Two databases of one tenant cannot.** A copy of the database started beside production, to rehearse
  a restore, needs [a ledger of its own](/guides/backups/#trying-a-backup-beside-production), or
  production forgets whom the copy forgets.
- **A plain file of your own** gains nothing: a SQLite file already is one, written atomically.

A project from `create-bounda` comes with a ledger: `./ledger/forget-ledger.db` with SQLite, left
out of Git; a third PostgreSQL database, in `FORGET_LEDGER_URL`; or the keeper on Cloudflare.

Its other keys, such as `keepFor` and `timeout`, are in [the configuration
reference](/reference/configuration/personal-data/#forgetledgerstore). [Keeping the forget
ledger](/personal-data/ledger-upkeep/) says how long an entry stays and how to prune it.

### On Cloudflare

Restoring a Durable Object's storage takes back everything in it, a ledger included. So the ledger
lives in the tenant's keeper, another Durable Object in the same jurisdiction:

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

The Worker exports the keeper's class, `createBoundaKeeper({ registry, config })`, bound as `KEEPER`
([tenant keys on Cloudflare](/adapters/cloudflare/keys/#tenant-keys)). There is no ledger in Workers KV,
which states no bound on how late it shows a key it has taken
([why](/adapters/cloudflare/keys/#the-forget-ledger)).

### Which apps need one

An app that [declares personal
data](/reference/configuration/personal-data/#what-declares-personal-data) does not start without a
ledger: a field marked `personal()` or `person()` anywhere in the registry, a read model that
projects Bounda's `PersonalDataForgotten`, or a category in `bounda.personal-data.ts`. Nor does one
whose store holds events of a type an earlier deploy marked that way, even when no module marks anything
now.

- `createApp` fails with a `ConfigurationError` that names what declares it and what to set. So do
  `boot`, the CLI, every host and a Durable Object, which start through it.
- With the generated `.bounda/register.d.ts`, `defineConfig` makes it a type error.

| App | Its ledger |
| --- | --- |
| On `memory()`, or SQLite in memory (`sqlite({ memory: true })`) | One in memory, as its keys are: nothing it keeps outlives the process |
| A [test app](/personal-data/testing/), over any adapter | One in memory too |
| Either of them, with a `forgetLedger` configured | The configured one, always |
| One that declares no personal data | None: it has no person to forget |

## What the runtime does with it

### Before a commit

Every forgetting is written to the ledger first and commits after, whoever asks: `forget`, a policy
or a process, the [retention](/personal-data/retention/), `forgetAgain`. Nothing is forgotten,
restricted, redacted or disclosed that the ledger has not taken.

| Change | Written to the ledger |
| --- | --- |
| A forgetting, a restriction, a redaction, the first disclosure of a category to a recipient | Before it commits, as an intention |
| A lift of restrictions, or its announcement | Once it commits |
| Anything that touches no personal data | Never: the command does not call the ledger |

An intention the ledger does not take, refused or not answered within its
[`timeout`](/reference/configuration/personal-data/#forgetledgertimeout), changes nothing, so trying
again is safe:

- The call fails with [`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable),
  the ledger's error as its `cause`.
- A policy's run fails, and is retried as any other.
- The port that would disclose is not called.
- The retention holds the person, and tries again later.

A tenant that is [frozen](/personal-data/freezing-a-tenant/) or forgotten is refused by the ledger's
fence: the forgetting fails with the fence's error, `TenantFrozenError` or `TenantForgottenError`,
and nothing is written.

### At the start

Before it serves anything, the app reads what the ledger took since the database last read it. It
commits again each forgetting the database does not hold, under its own id, time and reason, when
the person still holds a key the entry names. This is a reconciliation.

- **After a normal start** it finds next to nothing.
- **After a restore** it finds exactly the forgettings made since the copy was taken, and the
  intentions whose commit never happened.
- **The read models** that show those persons hear of it before the start resolves.
- **[Former ledgers](/personal-data/moving-the-ledger/)** are read the same way, after the one in
  force.
- **Someone who came back** keeps their data. An entry whose forgetting the database holds is
  skipped, and a key the entry does not name was given to the person after it.

The app logs how many it committed again, and how many of those were intentions whose commit the
ledger never heard of:

```
committed again forgettings the database did not hold
```

A Durable Object does this on every cold start, and restoring its storage restarts it.

### While the app runs

- **Every [`reconcileEvery`](/reference/configuration/personal-data/#forgetledgerreconcileevery)**,
  five minutes unless you set it, the app reads the ledger again. One instance takes each round,
  whichever finds it due first, among those whose role runs the worker. A Durable Object takes it on
  the passes it wakes for, and never wakes for it alone.
- **A database restored under the running app** is reconciled at once, on the next pass that [finds
  the restore](/personal-data/restores/). Nothing read from the copy is handed out before then,
  by a [read](/guides/after-a-restore/#reads-after-a-restore), a [command or a
  handler](/guides/after-a-restore/#commands-and-pending-work).
- **A subscriber, `forget-ledger`**, copies every `PersonalDataForgotten`, change of restrictions
  and redaction of the stream to the ledger again, in batches and with a policy's guarantee. So an
  intention is marked committed even when its process did not live to do it, and a batch the ledger
  refuses is delivered again.
- **Configuring a ledger on an app that already forgot people** copies those forgettings first.

`getLag` and `bounda.dispatcher.lag` show how far behind that subscriber is. Keep its lag near zero,
as for any other.

### When a commit never happens

A process may stop between the intention and its commit, or the database may refuse the transaction.
The next reconciliation then commits the intention, since forgetting is what was asked, and counts
no [restore](/personal-data/restores/) for it.

- **A `forget` that rejected after its intention was written** still forgets the person then.
  Calling it again forgets them at once, and is never an error.
- **A forgetting the retention made**, by this database or by another on the same ledger, is
  committed only if the retention would have forgotten the person when it was made, by the
  retention the database had accepted then and all the activity this database holds now. Someone
  who came back here, or whose processing was restricted, keeps their data. A restored
  database that holds someone as forgotten, or never saw them active, lacks what they did after its
  backup: what the entry names of them goes, once its commit is known and unless a command was
  scheduled for them here since. Who became due only since is left to this database's own
  [retention](/personal-data/retention/).
- **A forgetting a policy or a process asked for** is not committed while a
  [restriction](/personal-data/restricting/#a-forget-of-your-code) covers what it would forget, nor
  ever once the person was restricted after it was written. Its run failed, so its dead letter
  forgets them once the restriction is lifted. One whose module names a basis for restricted data is
  committed as any other.
- **A young intention waits.** The reconciliation leaves one younger than a minute
  (`FORGET_LEDGER_GRACE_MS`, from `@bounda-dev/core`) to the next, due once it is old enough: its
  forgetting may still be committing, with its own actor. After a restore the instances find, the
  reconciliation commits them at once, since the copy cannot be committing any of them.
- **In the [access log](/personal-data/access-log-changes/)**, the
  `forget` that rejected is recorded as `failed`. The reconciliation that commits it is one
  `reconciliation` record, which counts it in `intended` and counts every entry it applied, by kind.

### When the ledger does not answer

Each call to the ledger is given up after its `timeout`, ten seconds unless you set it, with
[`FORGET_LEDGER_TIMEOUT`](/reference/errors/#forget_ledger_timeout). The call may still land after
that: an intention whose forgetting failed that way is applied by a later reconciliation that reads
it.

| What was under way | What happens |
| --- | --- |
| A forgetting, a restriction, a redaction, a first disclosure | It fails, worth retrying, and changes nothing |
| Any other command | It is served: a running app goes on |
| The start | It waits for the reconciliation however long it takes, since the `timeout` bounds each call alone. A ledger it cannot read fails it with [`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#forget_ledger_unreconciled), the ledger's error as its `cause`. Start again to try again |
| A round, while the app runs | It is tried again after 30 seconds, then twice as long after each failure, up to an hour |
| A CLI command that starts the app | It needs the ledger too. [`bounda forgotten`](/reference/cli/forget-ledger/#bounda-forgotten) does not: it reads the event store without starting the app. One that [only looks](/reference/cli/shared/#commands-that-only-look) needs it to hand out personal data, and not for `bounda status` |

**Alert on it.** While the last round failed, or a restore found under the running app is not
reconciled yet, `getLag()` says `forgetLedger: { reconciled: false }`. An app without a ledger, one
that declares no personal data, reports `forgetLedger: null`.

**Give it a store at least as available as the database.** Everything personal depends on it. In
exchange no forgetting is lost to a restore: each is in the ledger before it commits.

### Who a late commit names

The ledger keeps who asked, by the id [`as`](/concepts/ids-causation-and-correlation/#who-acts) gave
them. A forgetting or redaction committed later than its call names that actor in `metadata.actor`,
as the call would have:

- one the reconciliation commits, after its process stopped or after a restore;
- one [applied again by hand](/personal-data/moving-the-ledger/#entries-no-app-applies), or by
  `bounda forget --from`, over whoever applies it.

An entry that names nobody, as the retention's, is committed again by nobody, or by whoever applies
it by hand.

### Entries only newer code knows

An entry may hold a field this version of Bounda does not know, or a change of restrictions of a
type it does not know, after a rollback to an earlier release. It is never applied as another kind:
read as a forgetting, it would forget the person as a whole.

- The reconciliation leaves it for the newer code that wrote it, applies the rest, and counts it in
  `waiting`.
- `applyAgain` and `forgetAgain` reject with
  [`ForgetLedgerEntryAheadError`](/reference/errors/#schema_ahead) before applying any entry.

## How it works

**One id on both sides.**

- An event's id and time are set before its transaction, and the transaction appends the event with
  them. So the ledger and the database name one forgetting by one id, and the ledger keeps one entry
  per event however often it receives it.
- A policy's or process's `forget` writes its intention just before its run's transaction opens,
  once the run has decided.
- The entry reads `committed: false` until the commit returns, which appends it again as committed,
  as the subscriber does after. A committed entry the database lacks was undone by a restore. An
  intention it lacks may never have committed.

**Which key an entry destroys.**

- An intention names the keys it covers, of those the person held when it was written, and is
  committed only while they still hold one. A key it does not name was given to them after, as when
  they come back and register again, and is kept.
- A person forgotten more than once is forgotten again in the order they asked, though the commit of
  an earlier one reached the ledger after a later one. The order counts: a field may have moved
  between the two to a category the law keeps, and the later forgetting would keep what the earlier
  one destroyed. Neither waits for the other: an earlier one that newer code has to apply, or that is
  in a [former ledger](/personal-data/moving-the-ledger/) that cannot be read, is applied after.
- The check and the forgetting are one transaction, so instances starting together forget a person
  once.

**How it reads the ledger.**

- The ledger hands its entries out in the order it took them. A SQL or Durable Object ledger numbers
  each write as it commits, behind every one before. So an entry that lands long after its time, as
  one whose call was given up for the `timeout`, is read all the same.
- Before it commits a forgetting the database lacks, it reads that person's entries, in the
  [former ledgers](/personal-data/moving-the-ledger/) it is still reading too, for those asked for
  earlier.
- The database keeps a cursor: where the last write it read landed in the ledger. A restore takes
  the cursor back with the copy, which is why the read then returns what the copy lacks.
- No clock decides what a read reaches. Every write lands past the highest landing the database has
  read, so one by an instance whose clock runs behind is read, and so is one in a store the ledger
  just moved to.
- There is a cursor for each store, told apart by a mark the store holds (`forget-ledger:store`),
  kept under a name of the configuration that names it. A store the database never read, as one the
  ledger moved to or a copy the configuration names otherwise, is read from its first entry.
- While a deploy rolls out, instances still on the configuration that names the old store never move
  the cursor of the new one.

**How rounds are shared.**

- The time of the last round is kept in the database, so a restore takes it back too and cannot hold
  the next round off.
- The wait after a failure is kept in `bounda_checkpoints`, beside the cursor. Every instance waits
  for the longest, and a restart backs off from where it was. A start always tries once, and the
  first reconciliation that succeeds clears the wait.
