---
title: Marking a field later
description: Seal what was written before a field was marked, in the background, while the app runs.
---

A field marked after events were written finds those events holding it in the clear, and naming
nobody. The runtime fixes that in the background: the worker walks the whole stream from its first
event and seals, in place, each value a field marked now holds in the clear, with the key of the
person the marks name, who becomes the event's person. Then it does the same for the payloads of
scheduled commands and dead letters, and for the error text of a policy's or a process's dead
letter that failed before the marks, whose work names someone now. From then on `forget`, the
[export](/personal-data/exporting/) and [restricting](/personal-data/restricting/) reach that data as
if it had been marked from the start. Nothing to configure, nothing to run: it starts when an app
whose schemas mark anything starts, and the lifecycle events of a process, whose state marks its
fields the same way, are part of the stream it walks.

It walks once per set of marks. Its position is kept under a fingerprint of every mark of the
registry, so adding, removing or moving one walks the stream again from the start, and a restart
with the same marks walks nothing twice. Once it reaches the head it goes through the scheduled
commands, dead letters and remembered answers, and from then on reads what comes after once a
minute: an instance still running the old marks, as in a rolling deploy, writes in the clear for a
while, and what it writes is sealed that much later, the stores included, which the walk goes
through again on each pass for as long as such an instance renews its lease, and once more after.
One instance walks at a time, under a lease kept in
`bounda_checkpoints`; a batch that fails, because the [key wrapper](/personal-data/keys/) does not
answer, say, holds the walk for every instance, 30 seconds and twice as long after each failure in
a row, up to an hour, and the worker logs it.

A person forgotten before the marks were added has no key to seal with, and creating one would make
what their forgetting should have covered readable again. What an event held of them before their
last forgetting is sealed under a key no store keeps, and reads as `null`, as if it had been marked
then; what came after, once they were registered again, is sealed under the key they hold now. A
scheduled command gets the same by when it was scheduled, which its entry keeps, and a dead letter by
when it failed: one written before a forgetting of its person is sealed under a key no store keeps,
one written after under their key, and one that nothing says the time of, a command scheduled by a
version that did not record it, is taken as written before. The text of an error never gets a new
key, as when a handler fails. The worker logs `personal data of persons forgotten before it was
marked is sealed for good; the read models that project it are rebuilt` with the event types, and
[rebuilds](/guides/rebuilding/) each read model that projects one of them,
unless its view states it holds no personal data: its rows may keep what it projected before the
forgetting reached those fields, in the clear or derived from them, and the rebuild replays the
events with them forgotten. The event types are recorded in the transaction that seals the values,
so a crash in between leaves no read model out, each with a mark drawn for that seal: a read
model's table keeps the marks of the seals it was filled after, so the seals made again once the
stream went back to a copy, which draw other marks, leave none behind either, however many there
are and whichever code makes them. The same marks find a table that went back to a copy filled
before a seal, which no event tells, since neither sealing nor the rebuild after it appends one: a
read model's [database of its own](/guides/after-a-restore/#read-models-in-another-database) restored
alone, or the database restored under the running app to a copy taken while the rebuild ran. Every
pass of the worker, and every query or export once it read, compares each table with the one found
past every seal; a query or export that read one gone back is refused, though it was rebuilt again
by the time the read is checked, and the read model is rebuilt again. Until the rebuild is done, a query or export of the
read model is refused with [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring), serving nothing: on
the instance whose worker sealed them at once, on any other that runs the worker from its next
pass, and on one that runs none from its next read. A read runs a slice of the rebuild, as many
events as the worker's, and the worker rebuilds it a few batches a pass; a rebuild under way that
started before the values were sealed starts again from a fresh table, so a read model is served
again once the backfill has sealed the last such value and the rebuild after it is done. A snapshot
folded from fields in the clear is dropped with the batch that seals its stream, since it names
nobody a `forget` would remove it for, and the next command folds the stream again.

What it cannot seal stays as it was, and the worker says so: a value in the clear in an event whose
`person` field is empty, `personal data written before its marks names no person and stays in the
clear`, with the event types, and a scheduled or dead-lettered command whose `person` field is
empty, `commands stored before their marks name no person and stay in the clear`. An event whose
`person` field changed since it was sealed keeps the person it was sealed for. A person whose
processing is restricted has their data sealed all the same: sealing protects it, and processes
nothing.

An event of a type that marks fields, stored in an older shape that its
[upcasters](/guides/changing-events/) bring up to date, is rewritten in its current one: what it
holds sealed is opened, `null` where no key opens it any more, as the upcasters read it, the
upcasters run, and the fields its schema marks today are sealed under the person it was sealed for,
or else the one its current shape names, before it is written in place with the current schema
version. A field an upcaster renamed or computed is sealed under its name of today, and one it
dropped is gone from the store. So is what they leave under a key the current schema does not
declare, personal or not, sealed or in the clear, as an event written today never holds it:
`({ ...payload, street: payload.address })` leaves `address` behind, which no mark says is
personal, so a `forget` would end `street` and leave its value there. The same goes for the keys of
a `z.object` the schema declares, alone or in a `z.array`, but not for those inside any other type,
as a `z.union` or a `z.record`.
Declare in the schema whatever you still need. A process's lifecycle event whose [state](/personal-data/marking/#in-a-processs-state) is
stored in an older version is rewritten the same way: the state in its current shape, the event at
the state's schema version. So is a scheduled command or a dead letter of a command that marks
fields, stored in an older version and holding, in the clear or sealed in another category, a value
its current shape marks: its payload in the command's current shape, sealed, each value under the
person it was sealed for, or else the one its current shape names, at the command's schema version,
under the name it was stored under. One whose upcasters throw stays as it was stored, and the worker
logs `a scheduled command stored in an older shape stays as stored, its upcasts throwing; it fails
when it runs`: in the scheduler, it ends in a dead letter when it comes due. One with a field of its
current shape that the values of several persons feed stays as it was stored too, since no one
person's key may seal that field, and the worker logs `a scheduled command stored in an older shape
stays as stored, the values of several persons feeding a field of its current shape; it runs as
stored`: its upcasters bring it up to date when it runs, as before. An event whose upcasters throw
stays as it was stored too, sealed as its marks say there, and the worker logs `an event stored in
an older shape stays as stored, its upcasts throwing; what only its current shape marks stays in the
clear until code that reads it runs` once for it on each instance: the walk seals the rest of the
store and goes back to it once code that may read it runs, on another instance or this one
restarted, which rewrites it as above, its person forgotten meanwhile or not; `caughtUp` waits for
it. An upcaster that throws on what newer code wrote stops the walk before the event instead, as an
event newer code wrote does. While an instance on other marks renews its lease, as one still running
the previous code in a rolling deploy, which may not know the current version, events are left in
their stored shape and sealed as their marks say, scheduled commands and dead letters in an older
version are left as they are, and the walk goes back to the first it left once that instance has
stopped; `caughtUp` waits for it. From then on an instance of the previous code refuses those
events, as it refuses the events a newer deploy writes: roll forward. An event another instance
wrote again while a walk read it, in its current shape or sealed, is never written over: the walk
stops before it and reads it again on its next pass.

An answer remembered under an [`idempotencyKey`](/guides/idempotent-commands/) is sealed under the
marks of its day, which said whom it quotes and in which categories: one sealed under other marks
is [erased](/personal-data/forgetting/#remembered-answers) by the walk, its key kept taken until it expires.

An event of a [retired type](/guides/retiring-events/#retiring-an-event-type), or of a
[retired aggregate](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process), and the state a
lifecycle event of a retired process carries, have no schema left to say what they mark, so the
walk seals what they hold in the clear by the marks the store recorded: every start records, once
per set, what each type it has a module for marks personal, and what the state of each process it
runs marks, in `bounda_event_marks`, and a type or a process keeps those sets once its modules are
gone. A field takes the category
every recorded set that marks it gives it; where sets disagree, the one of the set under which a
walk last sealed the whole store with no instance on other marks running, which the store keeps as
that set's `sealed_through`; where none settles it and a deploy may have left the field in the
clear, the app refuses to start, as [a retired type](/guides/what-a-start-refuses/)
says. The value is sealed for the person the
event names, or else the one that set's person field names, or else the one the newest set that
names somebody does; what is sealed already keeps its envelope. An app whose schemas mark nothing
any more, but whose store holds events of types an earlier deploy marked, still holds personal data:
it needs the [key wrapper](/personal-data/keys/) and the [forget ledger](/personal-data/forget-ledger/) as one
that marks fields does, and refuses to start without them, saying `The store holds events of types
an earlier deploy marked personal() or person(), so runtime.personalData.forgetLedger is required`
of the ledger and `The registry marks personal fields, or an earlier deploy did for events the store
holds, so runtime.personalData.keyWrapper must wrap their keys` of the key wrapper.

`app.getLag()` reports where the walk stands, `personalDataBackfill: { position, caughtUp }`, `null`
for an app that marks nothing: `caughtUp` once the walk has sealed the stream up to its head and
every scheduled command and dead letter as the marks of now say, which is when an export or a
`forget` reaches everything; what is written after is sealed as it is written, and an instance
still on older marks makes it `false` again until the walk has sealed what that instance wrote. The worker logs `personal data written before its marks is sealed` with what it
sealed once the walk catches up, and each batch it seals is a [`bounda.backfill`
span](/reference/observability/). When retention is configured, a person an event names only once
it is resealed has that event recorded as their last activity, so the [retention](/personal-data/retention/) forgets
them in their time.

## What a read model copied before

A projection that copies one person's value into another person's row, as the name of whoever referred
them, copies with it whom the value is of. While the event's field was not marked, the event did not say
it, and a forgetting would miss the copy. So once the walk has sealed such values, the worker
[rebuilds](/guides/rebuilding/) the read models that hold copies of them, by itself:

- **The read model goes on serving until the rebuild is done**, as it was.
- **If someone is forgotten before it is done**, once events it copied from are sealed, its queries and
  exports are refused with [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring) until it is,
  since it may show them. The rebuild then starts at once. So it is when a forgetting before the mark
  [kept](/personal-data/forgetting/) what the events held.
- **A forgetting that comes before the walk sealed the person's events** reaches the copy with them: the
  walk goes on at once, seals them for good, as above, and the read model is rebuilt. Until then the copy
  is shown, as what the events hold is.
- **It rebuilds nothing** when the events named their person already and only gave their values to that
  person's rows, in columns of the category the mark gives.
- **In a rolling deploy**, it waits until the last instance of the previous code has stopped, about a
  minute after. What that code writes meanwhile is served by both, except for a person who had no key yet:
  the new code reads their values as `null` until the rebuild.

**Upgrade first, mark later**: an earlier version of Bounda leaves no word of what it sealed, projected or
forgot. Mark the field in a deploy after the one that upgrades, or stop the previous code before it. If you
marked an event's field later with an earlier version, or one still projected after a read model was
rebuilt or first filled by this one, run `bounda rebuild` once for each read model that copies from it.

A column of a read model marked later is another matter: the read model is
[rebuilt](/personal-data/read-models/#a-column-marked-later) once the walk has caught up, and refused
until then.

## Renamed event types

An event type [renamed](/guides/renaming-events/#renaming-an-event-type), or one that
[took others in](/guides/merging-events/#merging-event-types), is one type for its personal data,
under every name in its `formerly` and its `merged`. Its events stored under any of them are read,
sealed by the backfill, forgotten, exported, restricted and redacted as its events of today. The
sets of marks a start recorded under any of its names are its own: the walk seals what a
[retired](/guides/retiring-events/#retiring-a-renamed-type) renamed type holds in the clear by
every set of its names, and a renamed type keeps its upcast module, with only `formerly` and
`merged`, when it is retired, or the sets recorded under its other names would belong to no type.

The marks name an event by the identity the store recorded for its names at the first start that
knew them: the first name of its `formerly` then, or its own name without one. Every later start
keeps it, so no rename changes what is sealed under them, not the first or a later one, not
reordering `formerly`, not renaming the event back to a name it had: an answer
[remembered](/personal-data/forgetting/#remembered-answers) before the rename replays after it, even from an instance of the
code before it, and the rename does not walk the store again, since that instance takes the same
walk. A [merge](/guides/merging-events/#merging-event-types) walks the store once more, and while
code from before it runs, neither the walk nor a redaction writes an event in its current shape:
that code reads the events stored under each merged name as a type of its own, in its own
versions. A merged name never names the marks. Merging into it a type that marked personal data
names the marks otherwise, once: the answers remembered before are erased, as after any change of
marks. Merging into a new name with `merged` alone names them after that name,
so to keep the answers of one of the types, list it in `formerly` instead. A new upcaster walks
again, as it always does.

A target of `redact`, and an entry of the [forget ledger](/personal-data/forget-ledger/), may name an event by
any name it was stored under, and its aggregate or process by any name it had: an export taken
before a rename or a merge names them so, and `redact` reaches the event by them. What a
redaction records names each event by the type it was stored under, and its stream by the name the
store keeps it under, so code from before the rename or the merge, an instance of a rolling deploy
or one started on a backup, finds it: the `events` of its `PersonalDataRedacted`, the read models
whose scrub it schedules and its entry in the ledger. What the app hands out names the current
type, aggregate and process: a
`PersonalDataRedacted` as policies, projections and [recipients](/personal-data/recipients/) receive it, a
tenant's export and
[`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded).
