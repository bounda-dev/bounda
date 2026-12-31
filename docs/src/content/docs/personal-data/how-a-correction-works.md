---
title: How a correction works
description: Every place a redaction reaches, in what order, and what happens after a failure, a restore or a deploy.
---

This page says what `redact` does after you call it: every place it reaches, in what order, and what
happens when a part of it fails. You need it when a redaction waits, after a restore, or while a
deploy rolls out. To correct a person's data, start with [Correcting a person's
data](/personal-data/correcting/).

## The order

1. **Check.** Every event and field is checked. A refusal here writes nothing to the
   database or the ledger.
2. **Record the intention.** The [forget
   ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it) takes the events and fields
   asked for, and who asked. When it does not, `redact` fails and nothing changes.
3. **Commit.** One transaction checks every event again, seals the values, clears what quotes them
   and appends `PersonalDataRedacted`.
4. **Project.** Each read model with personal fields writes over its copies. The worker rebuilds
   those that may have derived something from the old value.
5. **Let the old values go.** Once every read model is done, the worker removes the last copy of the
   old values, and clears what was written from them meanwhile.

## What the transaction changes

| What | What happens to it |
| --- | --- |
| The fields | Each value is opened and sealed anew, in place, under a key made for the redaction and let go at once |
| [Snapshots](/concepts/long-streams/#snapshots) of the streams it reached | Removed |
| [Remembered answers](/personal-data/forgetting/#remembered-answers) that name the person | Erased, results and rejections. Their idempotency keys stay taken |
| A scheduled command that holds an old value | Cancelled, as `forget` cancels it |
| The dead letter of a scheduled command that holds one | Removed |
| The error text of any other dead letter that quotes one | Sealed for good. The letter stays |
| The stream `bounda:<personId>` | Gains `PersonalDataRedacted` |

**A scheduled command holds an old value** when a field is equal to it or quotes it. The field is
one its command marks, or one sealed for the person. It is judged in the shape the command takes
[now](/personal-data/marking/#in-a-commands-payload). Commands the app no longer has count too.

**`PersonalDataRedacted` holds** the events and fields it reached, each with the [schema
version](#redactions-across-releases) that names them, the categories of the values, the scheduled
commands it cancelled, the dead letters it removed and the recipients to tell. It never holds a
value.

## What each read model does

A read model clears its copies when it projects `PersonalDataRedacted`, before its own projection of
the event runs, if it has one.

| The read model | What it clears | Then |
| --- | --- | --- |
| Projects an event type the redaction reached | Every `.personal()` field of the person's rows, whatever it came from, and its blind index. The read model may have kept a hash of the old value, or a reformatted copy, that no search finds | The worker rebuilds it |
| Any other with personal fields | Each personal field equal to an old value or quoting it, as [`expectRedacted`](/personal-data/testing/) finds one | Nothing: the rest of the row stays |

- **The person's rows** are those whose field marked `.person()` names them.
- **Both kinds of field.** It clears fields [sealed at
  rest](/personal-data/read-models/#sealed-at-rest) and [in the
  clear](/personal-data/read-models/#in-the-clear) alike.
- **A field in the clear that cannot hold `null`**, not `.optional()` or the primary key: the row is
  deleted. The rebuild, or a projection of the correction, writes it again.
- **A field not marked `.personal()`** is left. A read model that projects such an event must say
  [whose its rows are](/personal-data/read-models/), or that it holds no personal data, so an
  unmarked field is one your app states holds nothing of the person.

### The rebuild

The [rebuild](/guides/rebuilding/) runs in the background, a few batches of `dispatcher.batchSize`
events a pass, into a shadow table. Queries read the live table meanwhile. Once the shadow takes its
place, the rows read as the events now do, the correction's value where a projection wrote it.

A rebuild already under way when the redaction commits may have copied the old value:

| That rebuild | What happens |
| --- | --- |
| Is of a read model the worker must rebuild | It goes on from where it stood, after a restart too, and hides the person's values in its table as well. Another rebuild follows it |
| Is of any other, and writes a batch at least once a lease | Left to whoever runs it, by hand or as another release, until it has projected the redaction |
| Is of any other, and wrote nothing for a lease: paused with `maxEvents`, or its process died | The worker goes on with it from [where it stood](/guides/rebuilding/), a slice a pass, until it has |
| The same, but left by other code, or before it projected anything | Dropped. The next rebuild starts afresh |

## When the old values go

Until step 5 the old values are kept in an entry of the scheduler, sealed under the person's keys.
The entry is not filed under the person, so `forget` does not cancel it. The worker removes it once,
on every database:

- every read model with personal fields, and every rebuild of one, has projected the redaction;
- every read model to rebuild has been rebuilt from after it.

Work that read the old value just before the commit may have written it after. So the worker then
clears:

| Written meanwhile | What happens to it |
| --- | --- |
| An event of the person that holds the value sealed, whatever its type marks, retired ones included | A redaction of its own, by the names its current shape gives the fields |
| A scheduled command or a dead letter | As in [the transaction](#what-the-transaction-changes) |
| A subscriber's last failure that quotes it, when it is on an event of theirs, its delivery read their data, or it is kept in the clear | Its text is sealed for good |

### When a part fails or waits

| When | Then |
| --- | --- |
| A read model fails | The old values stay until it projects the redaction |
| A rebuild fails | It is tried again a poll later |
| The process crashes or restarts | It goes on from where it was: the entry is part of the database |
| This code has no module for a type the redaction reached, as the previous release while a deploy adds it | The entry waits for code that reads it |
| The type is of an aggregate this code retired, and the store held it at the start | The entry waits only while an instance on other marks runs |

The lag in `getLag` and `bounda status`, and the worker's log, show the first two.

### While several releases run

The old values wait for every release whose worker runs, each rebuilding its own read models. So a
read model only the newer code has is rebuilt before they go.

- An instance that runs the worker says, at each poll, that its release still runs. That holds for a
  lease.
- A release that said nothing for a lease is not waited for: one a deploy replaced, or one whose
  instances all run with `role: "web"`.

## What reads answer meanwhile

Queries go on reading the live table, with the values cleared as `null`.

A release the worker did not wait for catches up before it serves. It is one started again after a
rollback, one that serves only requests, or one that said nothing for a lease. It rebuilds each read
model that may still hold what a redaction took away:

- A read of one runs a slice of its rebuild, as many events as the worker's. Until it is done, the
  read is refused with [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring).
- It fails with the rebuild's error when that fails, and with `TENANT_FROZEN` on a frozen tenant,
  which takes no writes.
- The worker rebuilds them too, a few batches a pass.
- Reads of the other read models are served.

## After a restore

The forget ledger holds the redaction before it commits: the events and fields asked for, the
[schema version](#redactions-across-releases) that names them, and who asked. The next
[reconciliation](/personal-data/forget-ledger/#what-the-runtime-does-with-it) redacts them again
when:

- a backup taken before the redaction is restored;
- the commit never happened, because the process stopped in between.

It commits under the redaction's own id and time, and names who asked for it in `metadata.actor`. It
reaches every field sealed for the person, one its type no longer marks included. An event the
backup holds in an older shape is reached as [one stored in an older
shape](#an-event-stored-in-an-older-shape).

**It may wait, and the old value is readable until then.** A field split since the backup, in an
event with a [move that waits](/personal-data/changing-the-declaration/), cannot be redacted without
the one it was split from. The database had redacted it before the move, so only the copy waits. Look
at `status().forgetLedger` before you serve the copy: `waiting` counts it. Accept the move with
`bounda personal-data changes --apply` and the next reconciliation [redacts it](#a-redaction-applied-again).

**Several redactions of the same event** are applied again each in its turn. While others are left to
apply, the event stays in the shape it is stored in, so renaming a field after them leaves none
naming a field the event no longer has. Where the first cannot be applied in that shape, they
commit together. [`applyAgain`](/personal-data/moving-the-ledger/#entries-no-app-applies) does the
same with those given in one call.

**A redaction and a forgetting at once.** Whichever commits first settles it. The other finds
nothing left to open.

## When the transaction refuses it

An event may go, or a field move, between the check and the commit. The transaction then refuses the
redaction, with the same `ValidationError`, and commits the refusal in its place:

- Transactions run one at a time, so no reconciliation applies the intention after it while the
  database stands, on any instance.
- When a reconciliation applied the intention first, `redact` answers with what that applied.
- `redact` withdraws the intention in the ledger before it tells you. So neither a reconciliation
  after a restore nor `applyAgain` applies it.

**When the ledger does not take the withdrawal**, offered a few times with a growing wait, `redact`
fails with [`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable), and
`refusal` says why the redaction was refused. It stays refused while the database stands. A
reconciliation after a restore from a backup taken before the refusal may apply it. Calling `redact`
again does not withdraw it: each call is a redaction of its own, under its own id.

**What is kept of a refusal:**

- The withdrawal is an entry that redacts no event, a millisecond after the intention, under its id
  followed by `:refused`. The [tenant export](/personal-data/handing-back-a-tenant/) shows it.
- The ledger never lets it go before the intention, by the prune or by expiring entries on its own.
- The database keeps the refusal until no ledger it reads holds the intention. The periodic round
  after the prune removes it.
- An `ids` given to `createApp` that gives an id ending in `:refused` is refused with
  `ConfigurationError`.

## An event stored in an older shape

An event's type may have changed since it was stored. Its [upcasters](/guides/changing-events/)
bring it up to date on every read, and the [backfill](/personal-data/marking-later/) writes it in
its current shape later. You name its fields as the export gives them, in the current shape. A
process's event is named in its state's.

| When | What `redact` does |
| --- | --- |
| The type marks a field now, and every instance runs this code | Writes the event in its current shape, as the backfill would, and seals the field there, in the same transaction. The export lists it as redacted under the name it gave |
| An instance on other marks runs, as the previous code in a rolling deploy | Leaves the event in its stored shape, which that instance reads, and seals the stored fields the value comes from |
| A value the event holds waits for its [move to another category](/personal-data/changing-the-declaration/#changing-a-category) to be accepted | The same, which leaves that value where it is |
| The type marks nothing now | The same: the backfill never writes such an event anew |

A field named as an earlier shape held it, as an entry of the ledger recorded then names it, is
reached the same way, in that shape.

### Which stored fields it seals

The upcasters tell which stored fields give the value, by what the event reads as with each one
`null`. `redact` seals the fewest, those sealed or marked first, one alone and then several
together:

| The current field is | It seals | It keeps |
| --- | --- | --- |
| `[street, city].join(" ")` | `street` and `city`, every part | |
| `consent ? email : null` | `email` | `consent`, the guard, even when only the guard is marked |
| `` optIn ? `Hi ${name}` : null `` | `name` | `optIn`, though what is left still reads as a value |
| `consent ? { home: { street, city } } : null` | `street` and `city` | `consent` |
| `value ?? previous`, `previous` in the clear and unmarked | `value`, and `previous` when the field falls back to it whole | |
| `score > 5 ? "high" : "low"` or `CITIES[code]` | `score` or `code`, when nothing else of the event moves the field | |

- A field the current shape marks is reached even while the value it comes from is in the clear.
- The value counts as it is stored or as the upcasters make it over, trimmed or lowercased.
- A part of a value counts whatever it holds, a `true` or `false` too.
- A field in the clear is never sealed when it only selects the value or holds an equal one. It
  keeps its category.
- A field in the clear that nothing marks is never sealed when it is a part of a longer text, as
  `title` of `` `${title} ${name}` ``, or when the current shape keeps it as a field of its own.

### What it reads as afterwards

The fields the current shape marks that come from a sealed one read `null` as a whole, before the
backfill writes the event anew and after. The export lists them in `redacted`. The backfill seals
them for good again, under a key let go at once.

- A field the current shape does not mark reads as the upcasters make it: `hasEmail` of
  `email !== null` reads `false`.
- Where the upcasters do not tell which fields came from a sealed one, every marked field they leave
  `null` counts. The backfill logs a warning with the event's id and those fields,
  `the upcasts of an event a redaction reached in an older shape do not tell ...`.

### What it refuses of an older shape

Each message follows `redact cannot reach the event <id>:`. When the type marks a field now, the
same call reaches the event once every instance runs this code and no value the event holds waits
for its move. While one does, the message goes on to name the move: `..., and the event stays in the
shape it is stored in while what it holds in "invoices" waits for its move to "contact" to be
accepted: accept it, or redact "phone" too`.

| Message | Why |
| --- | --- |
| `it cannot tell which of the fields "address" comes from holds its value` | Two fields move it and neither holds it as such, as in `consent ? CITIES[code] : null`. Either may be only the guard |
| `it holds "kind", which "address" comes from, in the clear` | Reaching the value needs a field that `redact` never seals, as above |
| `redacting "address" would also change "phone"` | One stored field gives both. Ask for both, wait for the deploy to finish, or accept the move |
| `its upcasts make "address" of nothing it holds for the person` | No seal would make it unreadable |
| `its upcasts cannot read "address" once what it comes from is gone` | An upcaster throws on `null`, as `consent ? dob.slice(0, 4) : null` does. Sealing `consent` alone would leave `dob` readable where it is stored |

## A redaction applied again

A reconciliation, or `applyAgain`, applies all the fields asked of an event or none: a part would
count as applied and leave the rest readable. What it cannot apply, it leaves in the ledger and
reads again on every pass, and `applyAgain` answers `reconciled`.

| | It waits | This code can never apply it |
| --- | --- | --- |
| Why | `redact` would [refuse](#what-it-refuses-of-an-older-shape) it while another instance runs the previous code or a move waits, or [newer code](#redactions-across-releases) recorded it | See [below](#what-this-code-can-never-apply) |
| The rest of the entry | Waits with it | Applied, unless another event of it waits |
| `status().forgetLedger`, and `bounda status` | Counted in `waiting` | Counted in `blocked` |
| [Freezing the tenant](/personal-data/freezing-a-tenant/) | Refused | Allowed |
| Logged | No | A warning on every pass: `a redaction the forget ledger holds names a target this code can never apply ...`, with the person, the entry's id and why |
| How it ends | By itself, once the deploy has finished and the move is accepted | With code that can apply it, or a new `redact` by the names the export gives now |

- **The previous code**, reconciling beside this one, leaves the entry too, applying none of it.
- **Pruning.** Both prunes, the app's and `bounda forget-ledger prune`, keep the entry past
  `keepFor`, with every entry after it. One that can never apply is kept while its event holds a
  value that a key of the person opens, or one counted as theirs.
- **Ledgers that let entries go while no app runs**, one that [erases them on its
  own](/personal-data/ledger-upkeep/#a-ledger-that-erases-entries-on-its-own) or a keeper on its alarm: the
  reconciliation copies the entry under a later time once it is half of `keepFor` old, or `keepFor`
  less `reconcileEvery` when sooner.
- **`bounda forget-ledger stranded`** does not list it: the reconciliation still reads it.
- **`waiting` and `blocked`** count what the last reconciliation of the instance you ask left. They
  are `null` before its first, as on a frozen tenant, where none runs. After its start, only the one
  instance that takes the periodic round reconciles again, so another's counts may be stale. The
  warnings come from whichever ran.

### When the previous code has stopped

The reconciliation writes the event in its current shape and seals the fields in that same write.
Fields named in an earlier shape become the fields of the current shape they give. One another field
gives too is sealed as well, with a warning:
`a redaction sealed fields beside those it names, which this code cannot tell from them ...`. An
erasure seals what may hold the person's data rather than leave it readable.

The backfill never writes such an event first. It writes no event in its current shape until a
reconciliation leaves no redaction younger than a minute (`FORGET_LEDGER_GRACE_MS`), since the
previous code may have recorded one just before it stopped. That reconciliation has to run after
this instance started and the previous code stopped. Until one leaves none, another runs a minute
later. A redaction refused when it was asked, or with nothing of the person's left, holds nothing
back.

### What this code can never apply

| The entry names | Why |
| --- | --- |
| An event of a type that marks nothing now, in an older shape, where sealing would change another field or an upcaster cannot read `null` | The backfill never writes such an event anew. Code whose upcasters read that `null`, and make no other field of the value, applies it. Code that marks a field of the type does once its backfill can write the event |
| Fields in a schema version older than the one the event is stored in. Older code recorded it before the event was written in its current shape, and no reconciliation read it until after | No upcaster reads back: `it names its fields as schema version 1 held them, and is stored in version 2 since, which no upcaster reads back` |
| Fields of an earlier shape whose fields in the current one cannot be told | `... and which fields of its current shape that gives cannot be told` |
| A type with no module, as one it retired, in another schema version than the event's, where no recorded marks tie a field to the person | Nothing tells which values are the person's, so every one counts, in the clear too. Where marks do, those fields are sealed |

## Redactions across releases

A redaction records, with each event, the `schemaVersion` whose shape names its fields: of the
event's type, or of the state a process's event carries. The ledger's entry and
`PersonalDataRedacted` both hold it. It is the current version when the fields are named as the
export gives them, and the stored one when they were sealed in the stored shape.

| Code that reads it | What it does |
| --- | --- |
| Reads the type up to that version or further | Reads the names in that shape, and follows them through the upcasters. A field renamed since is still the one the redaction meant |
| Reads only an earlier version, as the previous release, or after a restore and a rollback | Applies none of it. The entry counts in `waiting`, the reconciliation reads it again on every pass, and the prune keeps it. `freezeTenant` rejects with [`SchemaAheadError`](/reference/errors/#schema_ahead), whose `redaction` is the entry's id |
| Any, of an entry with no version, from before Bounda recorded it | Looks for the fields in whichever shape of the event holds them |

Roll forward. Once every instance runs the code that recorded the redaction, the next reconciliation
applies it, but for what that code can [never apply](#what-this-code-can-never-apply).

An event sealed in its stored shape is named in the current one too, as `current`: that shape's
`schemaVersion` and `fields`, where the code could tell them. Code that reads the type that far uses
it once the event is stored at that version or later.

### What the app hands out

These name each event as the code that reads them does: `PersonalDataRedacted` as policies,
projections and [recipients](/personal-data/recipients/) receive it, the `redactions` of a person's
export, and a tenant's export.

- **The type** is the [current one](/personal-data/marking-later/#renamed-event-types).
- **The fields and `schemaVersion`** are in the shape the code reads: as `current` names them, or as
  the upcasters carry them there, with every marked field they make of them. `firstName` becomes
  `fullName`, of `` `${firstName} ${lastName}` ``. Nothing else of the event is read for it but the
  type it was stored under.
- **When the code cannot carry them there**, they are in the newest shape the redaction named that
  the code reads.
- **`current`** is left out once the fields are in a shape the code reads.

The store and the ledger keep them as recorded, so earlier code reads them in its own shape.
[`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded)
prints each entry as the ledger keeps it, with only its types under their current names.
