---
title: Changes in the access log
description: What the access log records of erasures, restrictions, corrections, purges and keys destroyed.
---

The [access log](/personal-data/access-log/) also records every change Bounda makes to personal data: a
person forgotten, restricted or corrected, entries purged, keys destroyed. You need it to show that a
right was honoured when the person asked, and that the [retention](/personal-data/retention/) forgot
those it was due to forget.

These records go [where every record goes](/personal-data/access-log/#where-the-records-go) and have
[the same fields](/personal-data/access-log/#what-a-record-says). One thing differs: they never name the
person. `persons` is empty, `personCount` says how many it changed, and `eventId` in the `detail` points
to the change in the store.

## What is recorded

Each call leaves one record, however it ends. Each change the runtime makes on its own leaves one too,
with `actor` `null`. Two of those keep the actor of the call they finish: [a lift](#unrestrict) and [a
tenant's forgetting taken over](#a-forgetting-recorded-once).

| `operation` | When it is recorded | What its `detail` names |
| --- | --- | --- |
| [`forget`](#forget) | A call on a client or in a policy's or process's run, and each forgetting the retention commits | The event, what it forgot and kept, what it removed |
| [`restrict`](#restrict) | A call | The event, the ground and the categories |
| [`unrestrict`](#unrestrict) | A call, and the lift the runtime makes once an announced notice runs out | The event, the ground and the categories |
| [`redact`](#redact) | A call | The event, and how much it sealed |
| [`forgetAgain`](#entries-applied-again) | A call, as [`bounda forget --from`](/reference/cli/forget-ledger/#bounda-forget---from) makes it | How many entries it was given, and how many persons it forgot |
| [`applyAgain`](#entries-applied-again) | A call, as [`bounda forget-ledger apply`](/reference/cli/forget-ledger/#bounda-forget-ledger-apply) makes it | What it did of the entries it was given |
| [`reconciliation`](#entries-applied-again) | Each one that [applied entries of the forget ledger again](/personal-data/forget-ledger/#what-the-runtime-does-with-it) | What it applied of each kind |
| `acceptPersonalDataChanges` | A call, as [`bounda personal-data changes --apply`](/personal-data/changing-the-declaration/) makes it | `{ categories }`, those whose change of declaration it accepted |
| [`forgetTenant`](#forgettenant) | A call, on a live app or on one started on a forgotten tenant | The event, and the copies of the tenant's key |
| [`retireTenantKeys`](#keys-destroyed) | A call | How many keys it destroyed |
| [`reseal`](#keys-destroyed) | A [reseal](/personal-data/rotating-keys/#rotating-the-tenants-key) destroys the keys nothing is sealed under any more | How many keys it destroyed |
| [`removeStaleTenantKeys`, `removeKeyCopies`](#copies-of-a-tenants-key) | Each copy of a tenant's key that was judged | Where the copy was, and what went with it |
| [`pruneForgetLedger`](#pruneforgetledger) | A prune of the forget ledger | How many entries it removed, and from which store |
| [`expireForgetLedger`](#expireforgetledger) | Entries written to a ledger that erases them on its own | How many, and when they go |
| [`clearForgetLedger`](#clearforgetledger) | A forgotten tenant's entries are cleared from a ledger's store | Which store |
| `purgeDeadLetters` | A pass of the [retention of dead letters](/guides/dead-letters/#keeping-resolved-letters) that removed any | `{ letters }`, how many: resolved ones past the retention, and held ones no restriction keeps any longer |
| `purgeSubscriberFailures` | A pass of the [retention of subscriber failures](/reference/configuration/runtime/#subscriberfailuresretention) that removed any | `{ failures }`, how many |

`personCount` is 1 for a person's change, the number of persons for entries applied again, and 0 for the
rest, whose `detail` counts what went.

## How a change ended

| `outcome` | When |
| --- | --- |
| `ok` | It changed what it changed, or found nothing to change |
| `refused` | It rejected before it changed anything |
| `failed` | It rejected once it may have changed something |

- **Refused** is an argument that does not validate, a ground article 18(1) does not name, a tenant that
  is not the app's, or an `actor` that `as` would refuse. The record leaves that actor out.
- **Failed** may be followed by the change itself. A forgetting whose intention reached the forget
  ledger is then committed by the reconciliation, which records it as it does.
- **`detail` is `null`** unless the change is `ok`, but for:
  - `forgetAgain`, `applyAgain`, `reconciliation`, `purgeDeadLetters` and `purgeSubscriberFailures`,
    which say how many by the time they settled, whatever their outcome;
  - a `failed` [`expireForgetLedger`](#expireforgetledger), which says what it was writing;
  - [the copies of a tenant's key](#copies-of-a-tenants-key), which always have one.

The runtime's own work:

| Work | What is recorded |
| --- | --- |
| The retention, a lift | Once it commits. One that fails changed nothing, leaves no record and is tried again |
| `forget` in a policy or a process | `refused` at once when the call is. Otherwise once the run commits. Two calls of one run for the same person, categories and reason forget once, and leave one record |
| A reconciliation | `ok` once it read the ledger through, `failed` when it stopped after applying some entries. One that applied nothing is not recorded |
| A purge | `ok`, or `failed` when it stopped after removing some. One that removed nothing is not recorded |
| A prune | `ok` when it removed an entry, and no record when it removed none. A prune of the app's that fails is `failed` |

## Why no record names the person

A log that named whom it forgot would keep, out of `forget`'s reach, the very id the forgetting was
asked to end. So a record carries the id of the event instead.

- The store's event names the person for as long as the store keeps it. Whoever holds the store can find
  whose change it was. Whoever holds the log alone cannot.
- The same `eventId` is in the [`recipientNotice`](/personal-data/access-log/#recipients) records of the
  change, so it ties it to the notices its recipients were told by. Those name no one either, whatever
  they told of.

The [GDPR reference](/reference/gdpr/erasure/) says why the event's id is enough.

## When the hook throws

A change is done once it commits, so a hook that throws cannot undo it.

- The record it did not take goes to the app's logger at `error`, under
  `personal data access unrecorded`, as `{ access, errorName, errorCode }`. The hook's error is quoted
  only under [`runtime.telemetry.errorText`](/reference/observability/#error-text) or
  `BOUNDA_ERROR_TEXT`.
- It is counted in [`bounda.access_log.unrecorded`](/reference/observability/#who-opened-personal-data),
  for an alert to catch.

| What was recorded | What happens then |
| --- | --- |
| A call that changed something | Rejects with the hook's error, the change made |
| A call that was refused | Rejects with the hook's error. It changed nothing, so nothing is logged |
| Work of the runtime | Goes on: an erasure that waited on an audit sink would keep data past its time |

What a process that dies between a change and its record leaves is in
[Limitations](/reference/limitations/#a-change-whose-process-dies-before-its-record).

## A person's data

### `forget`

| Field of `detail` | What it is |
| --- | --- |
| `eventId` | The `PersonalDataForgotten` it appended, or the one a reconciliation committed for it meanwhile |
| `reason`, `whole`, `categories`, `retained`, `expired` | What it forgot and what it kept, as [the event says](/personal-data/forgetting/#what-the-event-says) |
| `cancelledCommands` | How many scheduled commands it cancelled |
| `removedDeadLetters` | How many dead letters it removed |
| `recipients` | How many recipients it is to tell |
| `handler` | The policy's or process's key; `null` for a client and for the retention |

### `restrict`

| Field of `detail` | What it is |
| --- | --- |
| `eventId` | The `ProcessingRestricted` it appended; `null` when it added nothing, and `personCount` is then 0 |
| `ground` | The ground of the restriction |
| `categories` | The categories restricted; `null` for the person as a whole |

### `unrestrict`

The lift the runtime makes once a notice runs out is recorded as the actor who announced it.

| Field of `detail` | What it is |
| --- | --- |
| `event` | `ProcessingRestrictionLifted` or `ProcessingRestrictionLiftAnnounced`, whichever it appended |
| `eventId` | That event's id. Both are `null` when there was nothing to lift, and `personCount` is then 0 |
| `ground` | The ground lifted; `null` for every ground |
| `categories` | The categories lifted; `null` for every category |

### `redact`

| Field of `detail` | What it is |
| --- | --- |
| `eventId` | The `PersonalDataRedacted` it appended; `null` when nothing was left to redact, and `personCount` is then 0 |
| `events`, `fields` | How many events and fields it sealed |
| `categories` | The categories those fields are of |
| `cancelledCommands`, `removedDeadLetters` | How many scheduled commands it cancelled and dead letters it removed |
| `recipients` | How many recipients it is to tell |

### Entries applied again

`personCount` is how many persons they forgot, or applied an entry of.

| `operation` | Its `detail` |
| --- | --- |
| `forgetAgain` | `entries`, how many it was given, and `forgotten`, how many persons it forgot by the time it settled |
| `applyAgain` | `entries`, how many it was given, and what it did of them by the time it settled: `forgettings`, `restrictions`, `redactions` and `disclosures` applied, and those `held`, `reconciled` or `inapplicable`, as `AppliedAgain` tells each |
| `reconciliation` | `forgettings`, `restrictions`, `redactions` and `disclosures`, how many it applied of each kind; `intended`, how many of them were intentions whose commit had never happened |

## A tenant and its keys

### `forgetTenant`

| Field of `detail` | What it is |
| --- | --- |
| `eventId` | The `TenantForgotten`, the same on every call |
| `takenOver` | `true` when [another instance](#a-forgetting-recorded-once) took the record over from the call |
| `keyCopies` | `{ removed, refused, unreached }`: how many copies of the tenant's key it removed, how many it left, and how many tenants it could not reach looking for them |

### Keys destroyed

| `operation` | Its `detail` |
| --- | --- |
| `retireTenantKeys` | `{ versions, files }`: how many versions of the tenant's key it destroyed, and keys of its database files, with what was wrapped or encrypted under them |
| `reseal` | `{ personKeys, databaseKeys }`: the persons' keys it replaced, destroyed in its last transaction, and the database's previous key, once the last answer filed under it expired. Each has a record of its own |

### Copies of a tenant's key

`removeStaleTenantKeys` is a call. `removeKeyCopies` is the app's own, as a start and `createWorker`'s
`scheduled` run it, with `actor` `null`. Both leave one record for each copy they judged, given to the
hook with the copy's tenant.

| Field of `detail` | What it is |
| --- | --- |
| `namedBy` | The tenant whose configuration names the store that held the copy |
| `former` | Whether that configuration names it among its `formerTenantKeys` |
| `despiteLostKeys`, `despiteForgetting` | What the call [was told to remove all the same](/reference/cli/tenant-key/#bounda-tenant-key-remove-stale) |
| `moved` | Whether the copy, the tenant's only record, was moved into the store its configuration names first. A copy moved and then left is `failed` |
| `named` | What the store the tenant's configuration names held, once the copy was removed: `forgotten`, `holds`, `differs`, or `anew` for a live record while the copy holds the tenant's forgetting |
| `lost` | `{ versions, files }`: how many versions of its key, and keys of its files, went with the copy that the named store neither holds nor retired |
| `retired` | `{ versions, files }`: how many went that it had retired |

- **A copy that was left** is `refused`, or `failed` when its move or removal failed, or when it was moved
  and then left. Its `named`, `lost` and `retired` are `null`.
- **A call that rejects before it judges any copy** leaves one `refused` record, given to the hook with
  the tenant it started from. `namedBy`, `former` and `moved` are `null` in it too.
- **When the hook fails to take a record**, `removeStaleTenantKeys` judges every other copy before it
  rejects with the hook's error.

## The forget ledger

### `pruneForgetLedger`

| Who prunes | `actor` |
| --- | --- |
| [`pruneTenantForgetLedger`](/personal-data/ledger-upkeep/#keeping-the-ledger-short), as `bounda forget-ledger prune` runs it | Whoever the call names |
| The app's periodic reconciliation, past `keepFor` | `null` |
| The keeper of `@bounda-dev/cloudflare`, on its alarm | `null` |

There is one record for each store.

| Field of `detail` | What it is |
| --- | --- |
| `before` | No entry older than this is left |
| `entries` | How many it removed |
| `named` | Whether the store is the one the configuration names |
| `former` | Whether it names it among `formerForgetLedgers`, each of which the app's reconciliation prunes too |

### `expireForgetLedger`

A ledger of your own [without `prune`](/personal-data/ledger-upkeep/#a-ledger-that-erases-entries-on-its-own) erases
its entries on its own, with no code running then. So they are recorded as they are written, one record
for each write. An intention and its committed copy are two entries.

| Field of `detail` | What it is |
| --- | --- |
| `entries` | How many entries it gave an expiration |
| `expiresFrom`, `expiresUntil` | When the first and the last of them go, as `keepFor` sets them |

It is `failed` when a write rejected once it may have landed, and `detail` then says what it was
writing.

### `clearForgetLedger`

The runtime clears a [forgotten tenant](/personal-data/forgetting-a-tenant/)'s entries and marks once
every recipient is told. There is one record for each store, the ledger in force included.

| Field of `detail` | What it is |
| --- | --- |
| `namedBy` | The tenant whose configuration names the store; the forgotten one for the ledger in force |
| `former` | Whether it names it among `formerForgetLedgers` |

It is `ok` once the store holds nothing of the tenant. A clear that failed is `failed`, with `detail`
`null`, and is tried again 30 seconds later.

## Work that runs outside an app

Some of this work runs with no app, so it is told where its records go:

| What runs | What it takes |
| --- | --- |
| `removeStaleTenantKeys`, `pruneTenantForgetLedger` | The `registry` whose `bounda.audit.ts` receives the records, the `logger`, the `actor`, and the `errorText` their host resolves |
| `bounda tenant-key remove-stale`, `bounda forget-ledger prune` | They pass all of it, the actor from `--actor` |
| `createBoundaKeeper`, whose alarm prunes a ledger kept in a keeper | The `registry`, and the `logger` the records go to without `bounda.audit.ts` |
| A host of your own whose store prunes itself | Records each prune through `forgetLedgerPruneLogOf` |

## A forgetting recorded once

A tenant's forgetting is the one change no call can make again: its key is gone. So its record cannot
depend on the process that asked for it living long enough to write it. Whichever process dies, and
however many instances settle the forgetting, it is recorded once.

| What happens | Who records it |
| --- | --- |
| The call lives | The call, as every call is recorded |
| The call's process dies once the key was destroyed | Another instance of the tenant's app, as that call's actor, with `takenOver: true` |
| The hook fails to take the record | Any instance of the tenant's app, later, the same way |

Each later call of `forgetTenant` leaves a record of its own, with the same `eventId`. Apart from those,
a forgetting is recorded twice only in two cases:

- a process dies after the hook took the record and before the tenant key store dropped it;
- the tenant key store does not answer then.

A sink that keeps one record per `eventId` folds them into one.

### How it works

- The tenant key store keeps the record with the forgetting until the access log took it: who asked for
  it, and which instance takes the record, until when. The instance that asked is the first.
- The call records the forgetting, then has the tenant key store drop the record.
- The call's claim lasts as long as a lease. Once it runs out, any instance that settles the forgetting
  takes the record over: one that runs into it, or one that starts on it.
- While the claim holds, such an instance tries again on a later pass of its background work. An
  instance with `role: "web"` runs none.
- An instance that takes it over first removes the copies of the tenant's key the call never reached.
- An instance records only while it holds the record. The others leave it.
- The actor is kept in the tenant key store until then, and goes with the record.
