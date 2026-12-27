---
title: Erasure (article 17)
description: "What a forgetting erases, what an exemption keeps, and how you prove an erasure, under article 17 of the GDPR."
---

Article 17 gives a person the right to have their data erased, without undue delay, when one of the
grounds of 17(1) applies. In Bounda that is `forget`, which destroys the keys the data is sealed
under.

**What Bounda does**

- [`forget(person)`](/personal-data/forgetting/) deletes the person's keys. Every field sealed under
  them reads as `null`, in every event however old. Events are never deleted: this is
  crypto-shredding.
- `forget(person, { categories })` erases those categories alone. `bounda forget <person>` does
  either from a terminal.
- Every [recipient](/reference/gdpr/rights/#notification-to-recipients-article-19) that received
  their data is told, to erase it or, for what an exemption keeps, to restrict it.
- A category [an exemption of 17(3)](#what-an-exemption-keeps-173) applies to is kept until its
  retention ends.
- A copy of the database taken before holds the keys still. Once it is restored, [the person is
  forgotten again](#backups), while the forget ledger keeps their entry.
- [`expectForgotten`](/personal-data/testing/) checks in a test that no value of theirs is left
  readable in any table, log or span.
- The access log keeps [the record of each erasure](#the-record-of-an-erasure).

**What stays yours**

- Deciding that a ground of 17(1) applies.
- What the app writes outside the store, its logs among them.
- Data in fields you did not mark.
- [Ids that belong to one person each](/personal-data/marking/#whose-id-it-is). Two persons who share one
  are erased together.
- The [person's own id](/reference/limitations/#a-persons-id-after-a-forgetting), which stays, so it must
  say nothing about them. The records of the [access
  log](/personal-data/access-log/#records-that-name-a-person) hold it too.
- The [ids of who acted](/concepts/ids-causation-and-correlation/#who-acts) in the metadata of
  events, which stay.
- Telling other controllers, when the app made the data public, 17(2). No port declaration covers
  it.

## What `forget` reaches

| What holds the person's data | What happens to it |
| --- | --- |
| An event, or a read model's field [sealed at rest](/personal-data/read-models/#sealed-at-rest) | It reads as `null`, since its key is gone |
| A scheduled command that holds it | Cancelled. The dead letter of one that gave up is removed |
| A [snapshot](/concepts/long-streams/#snapshots) | Dropped |
| A [remembered answer](/personal-data/forgetting/#remembered-answers) that names them | Erased, and a key it needs to open is gone |
| The error text of a dead letter or a subscriber's last failure whose work read their data | It reads as `null`, since it is sealed under their keys too. The letter stays for its retry |
| A read model's field kept [in the clear](/personal-data/read-models/#in-the-clear) | Its read model must project the forgetting, or the app does not compile |

The keys, the commands and their letters, the snapshots and the answers go in one transaction, which
appends `PersonalDataForgotten` to the person's stream.

## What an exemption keeps, 17(3)

A category an [exemption](/personal-data/categories/) applies to outlives the forgetting while its
retention runs, restricted to what the exemption serves. When the retention ends, it is forgotten
too.

Bounda reads the exemptions from the declaration, as far as it shows that the processing is
necessary:

| Point | What is kept | Why |
| --- | --- | --- |
| (a) | Nothing | Freedom of expression and information is yours to weigh, under the law of your Member State, article 85 |
| (b) | A category on `legal-obligation` or `public-task` | Point (b) names both, in the words of 6(1)(c) and (e). Each basis already requires the processing to be necessary for the obligation or the task, so both are kept alike |
| (c) | Special data on `public-health`, 9(2)(i) | Its condition is the public interest in the area of public health itself |
| (c) | Special data on `health-or-social-care`, 9(2)(h), only when the category claims `erasureExemption: "public-health"` | Care is not by itself processed for that interest |
| (d) | A category processed for a purpose of article 89(1) that claims `erasureExemption: "archiving-research-or-statistics"` | The point holds only where erasure would render impossible or seriously impair the objectives of the processing, which you judge |
| (e) | Special data on `legal-claims`, 9(2)(f) | Its condition is the necessity for legal claims |

- **On `consent`, nothing is kept.** Withdrawing it leaves no basis to keep anything on, 17(1)(b).
  `erasureExemption` on it does not compile.
- **Legal claims over other data** are yours: do not call `forget`, or do not name the category. The
  [retention](/personal-data/retention/#data-you-need-for-a-claim-of-your-own) still forgets it when it
  ends, so copy what an open claim needs before then.
- **After an [upheld objection](/reference/gdpr/rights/#objection-article-21)** less is kept. 17(3)
  spares data from erasure, and does not allow processing what the person objected to.
- **The person is told.** The export's `rights` leave the category out of erasure. The export and
  the record of processing name each category's exemptions, with their point, in
  `erasureExemptions`.

## Backups

A restored copy brings back the keys of everyone forgotten after it was taken.

- The [forget ledger](/personal-data/forget-ledger/) forgets them again before the restored app
  serves anything. It is kept outside the database, and required of every app that declares personal
  data.
- Set its [`keepFor`](/personal-data/ledger-upkeep/#keeping-the-ledger-short) longer than the age of the oldest
  backup you may restore. An older one brings back whom the pruned entries named.
- A ledger that moved is read in [every store it was kept in
  before](/personal-data/moving-the-ledger/) that the configuration names among
  `formerForgetLedgers`.
- The runtime [finds a restore](/personal-data/restores/), whether the app was running or stopped.
  Nothing read from a copy is [handed out](/guides/after-a-restore/#reads-after-a-restore) before the ledger
  is reconciled with it.
- A read model in a database of its own, restored from another moment, serves [nothing it should
  not](/guides/after-a-restore/#read-models-in-another-database).
- A backup nobody restores is put beyond use by [retiring the tenant's older
  keys](/personal-data/restores/#old-backups) once it expires.

[Backups and restores](/guides/backups/) has the steps.

## A whole tenant

[`forgetTenant`](/personal-data/forgetting-a-tenant/) destroys the tenant's key, so nothing sealed
of it opens again, in the database or in any copy of it. The rest goes too:

- **What an instance could still open** with a key it keeps in memory, and what is kept in the clear
  and nothing would end: snapshots, remembered answers, subscribers' last failures, dead letters but
  those of the notices of the forgetting, and the rows of every read model but one whose view says
  it [holds no personal data](/personal-data/read-models/).
- **The forget ledger's entries of the tenant**, once every recipient of its data is told. They hold
  the ids of the persons it forgot, restricted, redacted or disclosed. They go from the ledger in
  force and from every store a move left them in, and the access log records each clear.
- **A copy of the tenant's key** left in a [store its configuration no longer
  names](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store), in an app that knows
  the whole project. `bounda tenant-key status` names one left.

What a copy of the database kept in the clear stays readable: see the
[limitations](/reference/limitations/).

## What is left of its recipients

A forgetting removes the record of which of the person's data went to which recipient, of what it
erases. Its `PersonalDataForgotten` keeps which ports and implementations it told through, as the
proof that article 19 was honoured.

Where the data went still matters once the persons are gone. A processor that hands a tenant back
tells the controller, whose own record of processing names the recipients and the transfers, 30(1)(d) and
(e). So the transaction of the forgetting also adds to a
count by recipient:

- one for each category the forgetting took the person off that recipient for;
- one for the person, once nothing of theirs is left with it.

The count is kept under the identity the recipient had, with its port, implementation, name, kind,
country and safeguard, and under whether the data was recorded as disclosed or presumed.
[`exportTenant`](/personal-data/handing-back-a-tenant/) hands the counts back as
`forgottenRecipient` parts.

### Why the count holds no person and no time

It names no one and holds no time, so it is anonymous data, outside the GDPR once the person is gone
(recital 26). An erasure leaves nothing of theirs in it:

- **A count of 1**, joined to the only `PersonalDataForgotten` that told that port, adds only the
  recipient's identity then to what that event already says. That is a fact about the recipient,
  kept in the record of processing anyway. The event is kept to prove the erasure and whom it told,
  5(2).
- **The earliest and the latest disclosure are left out.** Each is one person's own time, never an
  aggregate. Joined to that event, or to the recipient's own records, it would say when that
  person's data went where, which the forgetting erased.
- **A threshold would not help.** Hiding the times below some count would still keep them, and the
  count rises one forgetting at a time.

### When a person is counted

- Only when a forgetting takes them off a recipient. Forgotten again with nothing left, they count
  no more.
- A copy restored from before a forgetting holds the counts from before it. It counts the person as
  the forgetting commits again there.
- A port or an implementation the app no longer has is counted for what was recorded as disclosed to
  it, under the identity recorded then. For data it was only presumed to hold, it has no identity
  left to count under, and only the forgetting's event names it.

The forget ledger keeps the person, with each first disclosure of theirs to a recipient under each
identity and transfer. It keeps it only to tell the recipient after a restore, and only until it is
pruned past `keepFor`.

## The record of an erasure

The [access log](/personal-data/access-log-changes/) records every
erasure, whoever makes it. With it you show that each request was honoured, 5(2), without undue
delay, 17(1), and that the time limits your record of processing envisages for erasure, 30(1)(f),
are kept.

| What erases | What is recorded |
| --- | --- |
| `forget`, from a client, the CLI, a policy or a process | Each call |
| The retention | Each forgetting it commits |
| `forgetTenant` | The forgetting, [once](/personal-data/access-log-changes/#a-forgetting-recorded-once) whatever process dies. When its call dies first, the instance that settles it records it as that call's actor |
| `acceptPersonalDataChanges` | Each declaration accepted that keeps data for less |
| `forgetAgain` and `applyAgain`, which apply entries of the forget ledger by hand | Each call, for entries reached in another tenant's store too. `refused` while the ledger cannot be reconciled first |
| A reconciliation after a restore | Each one that commits forgettings again, those a record of a hand application tells on a copy taken before it included |
| `removeStaleTenantKeys`, and the tenant's own `removeKeyCopies` | Each stale copy of a tenant's key, and whether it moved the tenant's only record first |
| A prune of the forget ledger past `keepFor` | Each one: `bounda forget-ledger prune`'s, the app's and the Cloudflare keeper's |
| A ledger of your own that expires its entries | Each entry as it is written, with when it goes |
| The retention of dead letters and of subscriber failures | Each pass that removed any |
| `retireTenantKeys`, and a reseal | The keys each destroys |
| The clear of a forgotten tenant's entries | Each forget ledger's store it clears |

- **However it ends.** A call refused before it erased anything is recorded `refused`. One that
  rejected once it may have is recorded `failed`, and the store and the forget ledger finish what it
  did.
- **Apart from the database.** A restore takes the database back to before an erasure, and the
  record stays.
- **A sink that is down** does not undo an erasure, which is done when it commits, nor does it hold
  back the retention. A record it failed to take goes to the app's logger at `error` instead.
- **A process that dies** between an erasure and its record leaves no record. A person's forgetting still
  has its event. A prune, a purge or destroyed keys [have
  nothing](/reference/limitations/#a-change-whose-process-dies-before-its-record). A tenant's forgetting
  is recorded by another instance.

### Why the event's id is enough

Each record names no one. It carries counts, categories and the id of the `PersonalDataForgotten`
the store holds.

- A forgetting that left its person's id in a log it cannot reach would be a copy of it, kept for no
  purpose 5(1)(c) allows.
- The event names the person for as long as the store keeps it, as it does to prove the erasure and
  whom it told, article 19.
- No one who holds the log alone can turn the event's id back into a person.

## How it works

- **No write lands after a tenant's forgetting.** It raises a fence in the database, every read
  model's database and the ledger, which no write of the tenant passes, from any instance, however
  long ago it last read the tenant. Nothing lands after the ledger's clear either. A disclosure that
  raced it either landed first, and its recipient is told, or never reached its port.
- **Why the ledger's entries can go.** The tenant's key record refuses every copy of its database
  from then on. All a copy restored before then still needed of the ledger was whom to tell, which
  the forgetting read from every such store.
- **Which stores are cleared.** The ledger the tenant's configuration names, those it names among
  `formerForgetLedgers` and, in an app that knows the whole project, those other tenants'
  configurations name.
- **A tenant's only key record left in a former store** moves into the store in force when its app
  starts, or with `bounda tenant-key remove-stale`. So no key of a tenant stays where nothing erases
  it.
- **A tenant forgotten and later made anew** is named by `bounda tenant-key status`. Its forgetting
  is kept until the operator forgets it again or removes that copy explicitly, which is recorded.
