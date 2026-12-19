---
title: Correcting a person's data
description: Record the right value, then redact the wrong one out of history for good.
---

A person may ask that data of theirs that is wrong be corrected: the right to rectification,
article 16. Events are facts, so the corrected value is a new event of the app's own, and the wrong
one, kept in events that are never deleted, is sealed for good with `redact`, which is on every
`BoundaClient`, next to `forget`:

```ts
const exported = await app.exportPersonalData("c-42");
const wrong = exported.events.flatMap((event) =>
  event.data.email === "ana@old.example"
    ? [{ ...event, fields: ["email"] }]
    : [],
);
await app.redact("c-42", { events: wrong });
await app.commands.correctEmail({ customerId: "c-42", email: "ana@new.example" });
```

`redact` takes the events whose fields hold the wrong value, each as the person's
[export](/personal-data/exporting/) lists it, its `aggregateType`, `aggregateId`, `type` and `id`,
with the `fields` to seal, so an export record spread with `fields` is a target. Every event type of
the app is one, a [retired](/guides/renaming-events/#retiring-an-event-type) type, any of a
[retired aggregate](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process) and one that marks
nothing now included, and so are a process's lifecycle events that carry its state, a retired
process's too,
`ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and `ProcessTimedOut` of the stream
`process:<aggregate>.<process>`, whose fields are its [state](/personal-data/marking/#in-a-processs-state)'s. The types
offer by name the fields each marks `personal` and take any other name too, since a field no longer
marked may still hold the person's data sealed under earlier marks. What `redact` does with each
field depends on what the stored event holds in it:

| The event holds the field | `redact` |
| --- | --- |
| sealed for the person | seals it for good |
| in the clear, where its type marks it now, or, for a retired type or process, where a set of marks the store recorded marks it | seals it for good, as the [backfill](/personal-data/marking-later/) would have sealed it |
| `null`, where it is marked so | leaves it: there is nothing to seal |
| in the clear otherwise | refuses: `it holds "plan" in the clear` |
| sealed for another person | refuses: `it holds "email" sealed for another person` |
| not at all | refuses: `it holds no "note"` |

A field is named as the export gives it, in the event's current shape, or, for a lifecycle event,
in its state's, and an event the [backfill](/personal-data/marking-later/) has not yet written in that
shape, stored in an older one its [upcasters](/guides/changing-events/) bring up to date, is reached
all the same: in the same transaction `redact` first writes it in its current shape as the backfill
would, then seals the field there, so it reads, and is listed in the export, as redacted under the
name the export gave.
While an instance on other marks runs, as one still running the previous code in a rolling deploy,
which may not read the current shape, the backfill leaves such an event as it is, and so does
`redact`: it seals for good, in the shape the event is stored in, the stored fields the value comes
from, which the upcasters tell by what each reads as `null`, as after a forgetting. It takes the
fewest: those sealed or marked first, one alone and then together, and only when the field still
holds a value, a field held in the clear that nothing marks, as a whole value the field falls back
to, `value ?? previous`, never as a part of one, as the title of `` `${title} ${name}` ``, nor one
the current shape keeps as a field of its own. It seals the value, as it is stored or as the
upcasters make it over, trimmed or lowercased, rather than a field that guards it, as `consent` in
`consent ? email : null` or in `` consent ? `${first} ${last}` : "anonymous" ``, even where the
value is held in the clear and the guard sealed or marked, every part of a value made of several, a
`true` or `false` among them, and never a field held in the clear that only selects the value or
holds an equal one, which keeps its category. A field that does not hold the value as such, as the
score of `score > 5 ? "high" : "low"` or the code of `CITIES[code]`, is sealed only where nothing
else the event holds moves the field; beside another that does, either may only guard what the
other gives, as in `consent ? CITIES[code] : null`, so `redact` seals neither and refuses, `it
cannot tell which of the fields "address" comes from holds its value`. Once it has the
value, it never takes the guard of what is left, though that still reads as a value: of
`` consent ? `${first} ${last}` : null `` it seals `first` and `last`, of
`consent ? { home: { street, city } } : null` `street` and `city`, and of
`` optIn ? `Hi ${name}` : null `` `name` alone, the guard kept as it was; a redaction that
needs such a field is refused, naming it: `it holds "kind", which "address" comes from, in the
clear`. Then it reads the whole current shape with those fields gone: when another field of it
changes too, as when one stored field gives two, `redact` refuses, `redacting "address" would also
change "phone"`; ask for both, or redact once the deploy has finished and the event is written in
its current shape. A field the current shape marks is reached even where the value it comes from is
still in the clear, and refused where the upcasters make it of nothing the event holds, `its
upcasts make "address" of nothing it holds for the person`, since no seal would make it
unreadable. A field named as an earlier shape held it, as a ledger's entry recorded then names it,
is reached the same way, in that shape, as the [schema version](#redactions-across-releases) the
entry records names it. An upcaster that cannot read as `null` a value sealed for the person
cannot have that value sealed for good beside such an instance without leaving the event
unreadable, so `redact` refuses there, though a guard beside it would empty the field, as
`consent` in `consent ? dob.slice(0, 4) : null`, since sealing the guard would leave the value
readable where it is stored: `its upcasts cannot read "address" once what it comes from is gone`;
once that instance has stopped, the same call reaches it.

A field sealed so stays redacted once its event is read or written in its current shape: the fields
that shape marks that the sealed ones give read as `null` and are listed in `redacted` by the
export, as a whole, `address` of `[street, city].join(" ")` with `street` sealed, and the same
before the [backfill](/personal-data/marking-later/) writes the event in that shape as after, since the
backfill seals them for good again, under a key made for it and let go at once. A field the shape
does not mark reads as the upcasters make it, as `hasEmail` of `email !== null` reads `false`.
Where the upcasters do not tell which fields those are, as when they read a sealed field only to
decide on another, every field the type marks that they leave `null` counts, and the backfill logs
it as a warning, `the upcasts of an event a redaction reached in an older shape do not tell which
fields of its current shape what it sealed gives ...`, with the event's id and those fields.

A redaction applied again, by a reconciliation or `applyAgain`, never applies some of its fields
and not the others, which would count it applied and leave the rest readable. One that would
change another field so, meets an upcaster that cannot read as `null` what a field comes from, or
cannot tell a field's value from its guard, applies none of them: `applyAgain` answers `reconciled`, and the reconciliation reads its entry
again on every pass, so `bounda forget-ledger stranded` does not list it,
[freezing the tenant](/personal-data/freezing-a-tenant/) is refused while it waits, `status().forgetLedger.waiting`
counts it, and the prune, the app's and `bounda forget-ledger prune`, keeps it past `keepFor`, with
every entry after it; for a [keeper](/personal-data/ledger-upkeep/#keeping-the-ledger-short)'s alarm and a ledger that expires
its entries on its own, the reconciliation copies it under a later time once half of `keepFor` old,
or `keepFor` less `reconcileEvery` when that comes sooner.
This holds while an instance of the previous code
reconciles beside it too: that code leaves the entry where it stands, applying none of it, as
[below](#redactions-across-releases).
Once that instance has stopped, the reconciliation writes the event in its current shape and seals
it in that same write: the fields the entry names, when every one is of that shape, or, named in an
earlier shape, as an entry the previous code recorded names them, the fields of the current shape
they give, those another field gives too included, which it logs as a warning, `a redaction sealed
fields beside those it names, which this code cannot tell from them ...`: an erasure seals what may
hold the person's data rather than leave it readable. The backfill never writes such an event in
its current shape first: it writes nothing until a reconciliation that ran since the instance
started, and since no instance of the previous code runs, leaves no redaction younger than a
minute, `FORGET_LEDGER_GRACE_MS`, which an instance of the previous code may have recorded just
before it stopped, and runs another a minute later until one has. Nor does a redaction found
refused when it was asked, or with nothing of the person's left, hold the backfill back. One whose
fields give fields of the current shape this code cannot tell, it can never apply, as below.

The backfill writes in its current shape only an event of a type that marks a field now. Of a type
that marks none, an event stored in an older shape stays there for good, so a redaction applied
again that would change another field of it, or meets an upcaster that cannot read as `null` what
a field comes from, can never apply whole with this code. It applies the entry's other targets, and the
reconciliation reads it again on every pass, so the prune keeps it as it keeps one that waits,
until code that can settle it runs: code whose upcasters read that value as `null` and make no
other field of it applies it, and code that marks a field of the type waits, as above, for its
backfill to write the event in its current shape. Since nothing it waits for ends by itself, every
reconciliation logs it as a warning, `a redaction the forget ledger holds names a target this code
can never apply ...`, with the person, the entry's id and why, `redact cannot reach the event
<id>: <why>`; `status().forgetLedger.blocked` counts it, and `bounda status` says it; and it does
not hold a [freeze](/personal-data/freezing-a-tenant/).

This code can never apply a target that names its fields in a schema version older than the one
its event is stored in, as one recorded by older code before the backfill wrote its event and kept
by a copy restored after: no upcaster reads the event back into the shape that names them, `it
names its fields as schema version 1 held them, and is stored in version 2 since, which no upcaster
reads back`. Nor one whose fields, named as an earlier shape held them, give fields of the current
shape it cannot tell, `... and which fields of its current shape that gives cannot be told`. Nor one
of a type this code has no module for, as one it retired, named in another schema version than its
event is stored in, where no marks the store recorded tie a field of the event to the person: such
a target is sealed wherever the marks tie the person's data, never by name, and where no marks speak
of any field the event holds, nothing tells which of its values are the person's, so every one
counts, held in the clear too. The reconciliation applies the entry's other targets and logs it as
a warning, `a redaction the forget ledger holds names a target this code can never apply ...`;
`status().forgetLedger.blocked` counts it, and both prunes, the app's and `bounda forget-ledger
prune`, keep it, with every entry after it, while that target's event holds a value of the person's
that a key they hold opens, or one counted so; it holds no freeze, and `applyAgain` answers
`reconciled`. While another target of the entry waits, none of it applies, and it counts in
`waiting` and holds the freeze until that wait ends. Redact those fields again by the names the
export gives them now.

`waiting` and `blocked` count what the last reconciliation of the instance asked left: `null`
before its first, as on a [frozen](/personal-data/freezing-a-tenant/) tenant, where none runs. Each instance
counts its own, and after its start only the one that takes the periodic round, one of the
deployment at a time, reconciles again, so another's may be stale; the warnings come from whichever
ran.

A refusal is a `ValidationError`, `redact cannot reach the event <id>: <why>`, and so is an event
the store does not hold, of another type or that does not name the person; a stream and type the app
knows nothing of is refused as `redact cannot reach <aggregateType>.<type>: the app has no such event
type`, `the app runs no such process` or `it carries no state of the process`; and so are no events,
no fields and an empty id. Anything refused is refused before anything is redacted, and before
anything is recorded but when its transaction refuses it: the transaction checks every target again,
so an event gone or a field moved between the check and the commit is refused there, once the
[forget ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it) holds its intention. That transaction commits the
refusal in place of the redaction, and transactions run one at a time, so no reconciliation applies
the intention after it while the database stands, on any instance; one that applied it first makes
`redact` answer with what it applied, as if it had applied it itself. The refusal is kept until no
ledger the database reads holds the intention any more, pruned or expired: the periodic round
after the prune removes it then. The refusal then withdraws
the intention in the ledger before it is told, so no reconciliation applies it after a restore
either, nor `applyAgain`: an entry that redacts no event, a millisecond after the intention's time,
under its id followed by `:refused`, which neither the prune nor a ledger that expires its entries
on its own lets go before the intention, and which the [tenant export](/personal-data/handing-back-a-tenant/)
shows among the ledger's entries. No id the app gives ends that way: one an `ids` given to
`createApp` ends so with is refused with `ConfigurationError`. When the ledger does not take the
withdrawal, offered a few times a short and growing wait apart, `redact` fails with
[`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable) instead, with `refusal` set to why it was
refused: the redaction stays refused while the database stands, but a reconciliation after a
restore from a backup taken before the refusal may apply it, and calling `redact` again does not
withdraw it, since each call is a redaction of its own, under an id of its own.
Redact before you append the correction, so a copy of the old value a read model quotes in a field
is never confused with the new one.

In one transaction it opens each field under the person's key and seals the value anew under a key
made for the redaction and let go at once, in place, so from then on the field reads as `null`, as
a forgotten one does, in every event, under every key and in every copy of the database restored
from then on; it appends `PersonalDataRedacted` to the stream `bounda:<personId>`, with the events
and fields it reached, each with the [schema version](#redactions-across-releases) that names its
fields, the categories of the values, and the scheduled commands and dead letters it
removed, never a value. In the same transaction the
[snapshots](/concepts/long-streams/#snapshots) of those streams go, as do the person's remembered
rejections, which may quote the old value; a scheduled command whose payload holds an old value,
equal to it or quoting it, in a field its command marks or one it holds sealed for the person,
judged in the shape its command takes [now](/personal-data/marking/#in-a-commands-payload), of a command the app no longer
has too, is cancelled, and a scheduled command's dead letter that holds
one so is removed, as `forget` cancels and removes them; and the error text of a dead letter that quotes one
is sealed for good, the letter left in place. It resolves like a command, so `catchUpReadModels({
through })` waits for the read models, and the Durable Object's `redact` and the one in React
Router's `bounda` context wait for them themselves unless `consistency` is `"eventual"`. A field
that no key of the person opens any more, redacted or forgotten already, is left as it is, and
nothing left to redact appends nothing and resolves without events, so redacting the same field
twice appends once. A field moved to [another category](/personal-data/changing-the-declaration/#changing-a-category) is opened under the
key it was sealed anew under, and a field a forgetting [kept under a legal
obligation](/personal-data/categories/) is redacted all the same.

Everything that reads the field reads `null` from then on: `begin` and `evolve`, so the
aggregate's state has the field `null` until the correction sets it; a policy or process that
handles the event afterwards; an [upcaster](/guides/changing-events/), which runs on the payload
opened; a [rebuild](/guides/rebuilding/), which replays the event as it
reads now; and the export, which marks the field `redacted` on the event and lists the person's
`redactions`. The types say so already, `string | null`, as for a forgotten field. The access log
records nothing of a redaction, which hands nothing out.

A read model holding the person's personal fields writes over its copies when it projects
`PersonalDataRedacted`, before its own projection of the event, if it has one, runs. One that
projects an event type the redaction reached may keep what it derived from the old value without
quoting it, a hash or a value reformatted, so every field marked `.personal()`,
[sealed](/personal-data/read-models/#sealed-at-rest) or [in the clear](/personal-data/read-models/#in-the-clear), of the rows whose field marked
`.person()` names them reads `null` from then on, the values it did not derive from the old one
too, its blind indexes emptied; the worker then [rebuilds](/guides/rebuilding/)
it in the background, a few batches of `dispatcher.batchSize` events a pass, into a shadow table while
queries read the live one, and once the shadow takes its place the rows read as the events now do:
the correction's value where a projection wrote it, the rest as before. A rebuild of it under way
goes on from where it stood, after a restart too: one that started before the redaction, and may
have copied the old value, hides the person's values in its table as well, and another follows it. Any other read model with personal fields
writes `null` over each personal field of the person's rows that holds an old value, equal to it or
quoting it as [`expectRedacted`](/personal-data/testing/) finds a value, so a note that quotes the old email reads
`null` and the rest stays. A field kept in the clear that cannot hold `null`, because it is not
`.optional()` or it is the primary key, would keep the old value for as long as the row is there,
so the row is deleted instead, for the rebuild or a projection of the correction to write again. A
read model that projects such an event says whose its rows are or that it holds no personal data
([personal data in read models](/personal-data/read-models/)), so none serves what it derived from an old value
without the app having said so: a field it does not mark `.personal()` is one the app states holds
nothing of the person's.

The old values wait for this, sealed under the person's keys as the events held them, in an entry of
the scheduler that names nobody, until every read model with personal fields, and every rebuild of
one under way, has projected the redaction and every read model to rebuild has been rebuilt from
after it, each on its own database included; the worker then removes it, and makes unreadable what
work that read the old value just before the redaction committed wrote of it after: an event of the
person holding it sealed, whatever its type marks, one of a retired type, aggregate or process
included, gets a redaction of its own, by the names its current
shape gives the fields where it was written in an older one, a scheduled command or a dead letter goes as above,
and a subscriber's last failure on an event of theirs, or kept in the clear, that quotes it has its
text sealed for good. An instance whose code has no module for a type the redaction reached, as
one still running the previous code while a deploy adds that type, leaves the entry to code that
reads it, which rebuilds the read models that derive from it, as its reconciliation waits for what
newer code wrote; a type of an aggregate this code retired, which the store held when it started,
waits only while an instance on other marks runs. Every release whose worker runs counts, its read
models with personal fields and what they project: the entry waits until those of each such release
have passed the redaction, each release's worker rebuilding its own, so a read model only newer code
has, which derives from a type both read, is rebuilt before the old values go. An instance that runs
the worker tells that its release still serves them as its worker polls, for as long as a lease,
since only the worker passes a redaction; a release no instance told so for that long, as one a
deploy replaced or one whose instances all run with `role: "web"`, is not waited for. An instance
of such a release, started again as after a rollback or serving only requests, or one that told
nothing for that long, rebuilds each of its read models that may hold what a redaction settled
meanwhile took away before it serves it: a read that needs one runs a slice of its rebuild, as many
events as the worker's, and until the rebuild is done is refused with
[`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring), serving nothing, or fails with the rebuild's
error, and with `TENANT_FROZEN` on a frozen tenant, which takes no writes; the worker rebuilds them
a few batches a pass, and a read of the other read models is served meanwhile. The entry is part of
the database, so a crash or a restart only pauses it. A rebuild under way that has not projected the
redaction is left to whoever runs it while it writes a batch at least once a lease, by hand or as
another release's slices; one that wrote nothing for that long, paused with `maxEvents` or left by a
process that died, is taken over by the worker: one its code can go on with, a slice a pass from
[where it stood](/guides/rebuilding/) until it has; any other, left by other
code or before it projected anything, is dropped, and the next rebuild starts afresh. A read model
that fails keeps the entry, and with it the old values, until it projects the redaction, and a
rebuild that fails is tried again a poll later: the lag in `getLag` and `bounda status`, and the
worker's log, show both.

A person who [contested the accuracy](/personal-data/restricting/) of their data is usually restricted
while it is checked: `redact` is allowed then, as `forget` and the export are, and the command that
appends the correction names the person's consent, `app.commands.correctEmail(payload, {
processRestricted: "consent" })`, before the restriction is lifted with `unrestrict`. A redaction
is in the [forget ledger](/personal-data/forget-ledger/) before it commits, with the events and fields it was asked
for and the [schema version](#redactions-across-releases) that names them, and a restore of a copy taken before it, or a commit that never happened, redacts them again
at the next reconciliation, under its own id and time and naming in `metadata.actor` who asked for it, reaching each field sealed for the person by
its envelope, one its type no longer marks included, and an event the copy holds in an older shape
than the one the redaction named its fields in, as before the backfill rewrote it, as above. A redaction racing a
forgetting is settled by whichever commits first, the other finding nothing left to open. Every
[recipient](/personal-data/recipients/) that received data of the person in a category redacted is told, and a
read model may project the event from `projections/bounda/personal-data-redacted.ts`, typed
`PersonalDataRedactedEvent`.

From the command line, `bounda redact <person> --from <file>` reads the events, one a line as JSON
(see [the CLI reference](/reference/cli/person/#bounda-redact)).

## Redactions across releases

A redaction's entry in the forget ledger, and each event its `PersonalDataRedacted` names, record
with every event the `schemaVersion` of the event's type whose shape names its fields, or of the
state a lifecycle event carries: the current one when `redact` names them as the export gives them,
the stored one when the redaction sealed the fields of an event in the shape it is stored in. Code
that reads the type only up to an earlier version, as the previous release while a deploy rolls
out, or after a restore and a rollback, cannot tell what those names are in its own shape, so it
applies none of the redaction: its reconciliation leaves the entry where it stands and counts it in
`waiting`, reads no entry past it, its prune keeps it, and `freezeTenant` on it rejects with
[`SchemaAheadError`](/reference/errors/#schema_ahead), whose `redaction` is the entry's id. Code that reads
the type up to that version or further reads each field in the shape that version names, through the
upcasters from there, so a field renamed since, or a name given to another field since, is the one
the redaction meant: it seals the stored fields that field comes from, or, written in the current
shape, the fields of it that field gives. A field sealed in the shape its event is stored in is
named in the current shape too, where the code that sealed it can tell it, as `current`: that
shape's `schemaVersion` and its fields, which code that reads the type that far reads once the
event is stored at that version or past it, as once the backfill wrote it so. Roll forward: once
every instance runs the code that recorded it, the next reconciliation applies every target of it
that code can apply, and keeps one it can never apply, as above. An entry or a `PersonalDataRedacted`
written before Bounda recorded the version names none, and its fields are read as before, in
whichever shape of the event holds them, by any code.

What the app hands out of a redaction names each event as its code reads it: a
`PersonalDataRedacted` as policies, projections and [recipients](/personal-data/recipients/) receive it, the
`redactions` of a person's export and a tenant's export. Each names the
[current type](/personal-data/marking-later/#renamed-event-types), and, where that code reads a shape the redaction named the
fields in, `fields` and `schemaVersion` in the shape it reads: as `current` names them when that is
its shape, or as the upcasters carry them there, each to a field of that shape, with every field
the type marks that they make of them otherwise, as `fullName` of `` `${firstName} ${lastName}` ``,
reading nothing else of the event but the type it was stored under, or else in the newest shape the
redaction named them in that it reads; `current` is left out then. The store and the ledger keep
them as recorded, so code from before reads them in its own shape, and
[`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded)
prints each entry as the ledger keeps it, only its types under their current names.
