---
title: Renaming, merging and retiring events
description: Give an event type a better name, fold two into one, or stop recording one, with the old events still readable.
---

A stored event keeps the name it was recorded under, whatever the code calls it today. So a rename, a
merge and a retirement are all declared next to the event, and the old events are read through that
declaration.

## Renaming an event type

Every stored event carries the name of its type. To rename `OrderCreated` to `OrderPlaced`, rename
its module, `order-created.ts` to `order-placed.ts`, and list the name it had in `formerly`, in the
event's upcast module:

```ts
// app/domain/order/order-placed.upcast.ts
export const formerly = ["OrderCreated"];
```

Run `bounda generate`, as for any change to a module. From then on, an event stored as
`OrderCreated` is read as an `OrderPlaced`: `evolve`, projections, policies, processes, a rebuild
and an export see the current name, and every event written from then on is written under it. The
store is not rewritten. `formerly` stands alone when only the name changed, and sits next to
`upcasts` when the payload changed too.

- **Oldest first.** A type renamed twice lists both names, oldest first:
  `["OrderCreated", "OrderSubmitted"]`. The store records every name of the event, with the
  identity they share: the first name of `formerly` at the first start that records them, or the
  event's own name without one. Every later start keeps it, and it names the event's
  [marks of personal data](/personal-data/marking-later/#renamed-event-types) for as long as the event
  lives, so no rename erases the answers remembered for
  [idempotent commands](/guides/idempotent-commands/) nor sends the
  [backfill](/personal-data/marking-later/) to walk the store again: not the first
  or a later one, not reordering the list, not renaming the event back to a name it had. A name is
  current or former, never both, so an event renamed back lists in `formerly` the name it leaves:
  an `OrderPlaced` that is `OrderCreated` again exports `formerly = ["OrderPlaced"]`, and the start
  refuses it without, since it cannot tell it from a new event that takes an old name
  ([what a start refuses](#what-a-start-refuses)). `formerly` holds the event's own names only: a
  type merged into it goes in [`merged`](#merging-event-types).
- **The schema version counts on.** The version belongs to the event, not to its name: an
  `OrderCreated` stored in version 2 goes through the upcasters from version 2 on, as an
  `OrderPlaced` of version 2 does. Move the old type's upcasters into the new upcast module as they
  are; the next change of shape is one more at the end. Left behind, the start refuses the store:
  `order.OrderCreated was written in schema version 3, past the 1 OrderPlaced, the event it is now,
  reads`, saying to carry them over.
- **A former name is no other type.** `bounda generate` reads `formerly` without running the
  module, so it is an array of string literals, `as const` or not, and the start refuses a module
  whose `formerly` or `merged` is no longer what the generator read. Each one is the name of an event
  type, listed once, that no event or retired event of the aggregate has now, that neither the
  event's `merged` nor another event of it lists, and none is `ScheduledCommandFailed`: a name a
  new event takes back is refused. The generator and the start refuse the same, in the same words.
  A name the store never held is no error: a type can be renamed before any event of it is
  written.
- **A name stays as long as its events do.** Taken out of `formerly`, or `merged`, while the store
  holds events under it, it is a type no module names, and
  [the start refuses the store](#what-a-start-refuses). Taken out with no event under it, it
  stays the event's in the store: no other event takes it, as its name or in its `formerly`.
- **Reactions keep their names.** A policy, a projection or a process handler whose file is named
  after the old name, `notify-on-order-created.ts`, reacts to the event it became under its own
  name, so a policy keeps its place in the stream, and the files named after the event stay as
  they are. Its `+types` give it the current event. What names the event in code changes with it:
  the commands that record it (`events.orderPlaced(…)`), every `on`, a process's `config` and
  `correlate`, a check of `event.type` and a redaction target written in code. `bounda generate`
  and the start refuse a former name in an `on`, a `config` or a `correlate`, saying the current
  one. A file named after the old name and one named after the new, both reacting the same way,
  are refused as one reaction twice: keep one. Renaming a policy's own file, on the other hand,
  makes it another policy, under [another key](/concepts/ids-causation-and-correlation/#what-stays-outside):
  the old name's delayed runs and letters to retry are left behind, and during a rolling deploy
  both names react. The file of a projection or of a process handler is no key: its read model
  and its process are, so renaming one changes nothing they keep.
- **Only the global stream shows what is stored.** [Reading the stream](/guides/reading-the-stream/)
  hands out an event under the name and version it was stored with. Everything else hands it out
  under the current name: dead letters and last failures, a person's and a tenant's export, the
  `eventTypes` of a remembered answer, and what `catchUpReadModels({ through })` waits for.
- **Snapshots are folded again, once.** `formerly` is part of what folds the aggregate's state, so
  adding it retires the aggregate's [snapshots](/concepts/long-streams/#snapshots), as an upcaster
  does.

During a rolling deploy, an instance of the earlier code that meets an event written under the new
name cannot tell it was renamed: it answers [`SCHEMA_AHEAD`](/guides/changing-events/#what-the-runtime-checks), as for
any type newer code wrote. Its restart is refused once an instance of the new code has started,
whether or not it wrote anything: that start records the rename, and the earlier code takes the old
name without the new one, as a new event under the old name would. Roll forward
([deploying a change to events](/guides/releasing/#deploying-a-change-to-events)). The code
before a rename back is the exception: it declares the same names, another of them current, so it
starts. The new code reads what earlier instances still write under the old name, in any version
its upcasters cover, and a backup taken before the rename restores as it is: its events are read by
their names.

## Merging event types

Two types whose events now record one thing become one: the event they become lists in `merged`
the types it takes in. `OrderAddressSet` and `OrderPhoneSet`, both `{ value }`, merged into
`OrderContactSet`:

```ts
// app/domain/order/order-contact-set.upcast.ts
import type { Event } from "./+types/order-contact-set";

export const merged = ["OrderAddressSet", "OrderPhoneSet"];

export const upcasts = [
  // v1 → v2: one event for both, which says what it set by the type it was stored under
  (payload: { readonly value: string }, { type }) =>
    type === "OrderAddressSet" ? { address: payload.value } : { phone: payload.value },
] satisfies Event.Upcasts;
```

Each event enters the chain at the version it was stored with, whichever name it has, so payloads
that look alike, as these two do, would be read the same without the context's `type`, the name
each was stored under. The payload of today holds what either said, `{ address?, phone? }`: the
event's `payload` admits each part alone, and its `evolve` reads either. Two types whose versions
differ enter the chain at different links; the upcasters must carry each from where it was stored.

`merged` is a set, in any order, and lists every name the types it takes in were stored under: one
of them that was renamed before brings its own former names. Everything a former name is read as,
a merged one is too: the current name, in every reader, a redaction target and a dead letter
included. `bounda generate` and the start hold it to the rules of
[`formerly`](#renaming-an-event-type), in the same words, and refuse a name both list, or two
events list between them. As `formerly` does, it folds the aggregate's
[snapshots](/concepts/long-streams/#snapshots) again, once.

- **A new type, or one of the two renamed.** `merged` alone makes `OrderContactSet` a new type,
  whose [marks of personal data](/personal-data/marking-later/#renamed-event-types) are named after it,
  so when either type marked personal data, the answers remembered before the merge are erased
  once, as after any change of marks. To keep them, make the new event the one type renamed, which
  took the other in:

  ```ts
  // app/domain/order/order-contact-set.upcast.ts
  export const formerly = ["OrderAddressSet"];
  export const merged = ["OrderPhoneSet"];
  // and the same upcasts
  ```

  The marks name the event by the identity the store recorded for `OrderAddressSet`, never by a
  merged name, so the answers remembered before stay as long as the merge changes no mark:
  `OrderPhoneSet` marked nothing personal, and `OrderContactSet` marks what `OrderAddressSet` did.
- **Into a type that stays.** Delete the module of the type taken in and list it in the upcast
  module of the one that stays, which keeps its name and its identity. `OrderRejected`, a
  `{ reason }`, taken into `OrderCancelled`, a `{ reason }` too:

  ```ts
  // app/domain/order/order-cancelled.upcast.ts
  import type { Event } from "./+types/order-cancelled";

  export const merged = ["OrderRejected"];

  export const upcasts = [
    // v1 → v2: says who cancelled it, which only the type it was stored under told
    (payload: { readonly reason: string }, { type }) => ({
      ...payload,
      by: type === "OrderRejected" ? "shop" : "customer",
    }),
  ] satisfies Event.Upcasts;
  ```

  The upcaster tells them apart, and the version it adds is what runs it: an event stored in the
  version its event has now goes through no upcaster. Merged in version 1 as it was, every
  `OrderRejected` would read as a cancellation like any other, and nothing would say so:
  `bounda generate` and the start cannot tell two payloads that look alike from two that mean the
  same. Leave the version as it is only when they mean the same.

- **Review what reacts to it.** A policy, a projection or a process handler named after the
  event's current name, or a name in its `formerly`, now receives the events of every type merged
  in, those still to handle and those a rebuild replays: merging into a type means that, so read
  each one again. One named after a merged name, and an `on`, a process `config` or a `correlate`
  that names one, reacted to that type alone, and reacting to the type it was merged into instead
  takes every event of it, so the start refuses a merged name in any of them, and
  `bounda generate` in a file's name or an `on`. Fold the reaction into the one to the current
  type, when there is one: beside it, both would react to every event. Otherwise make it tell the
  events apart by their payload, which an upcaster shapes by the type each was stored under, since
  `event.type` is the current one for all, and name the current type: in the `on` of a policy or a
  projection, which keeps its file's name, and a policy its place in the stream and its letters
  with it; in the name of a process handler's file, which leaves its process as it was; in a
  process's `config` and `correlate`.
- **A merge takes in a whole event, for good.** The start that runs it records every name the type
  taken in was stored under as merged into the event, those no module lists any more too. From
  then on a start refuses a merged name back as a type of its own or listed in `formerly`, and a
  name of the event's own moved to `merged`. Listing in `merged` a former name of another event
  without its current or retired name is refused too, saying to list that one as well
  ([what a start refuses](#what-a-start-refuses)).
- **The backfill walks once.** When the event marks personal data, the backfill walks the store
  once more after a merge, and while code from before it runs, neither the walk nor a redaction
  writes an event in its current shape, since that code reads each merged type in its own
  versions. The marks a start recorded for each merged type are the event's own: when a type merged
  in marked personal data, the merge changes the marks, even to the same ones, since they now name
  one event where they named two, and the answers remembered before it are erased once.

## Retiring an event type

An event the domain no longer records stays in the store: its events are facts, and the streams
that hold them are read for as long as the store lasts. Retiring its type says so. The module keeps
its file name and exports nothing but `retired`:

```ts
// app/domain/order/order-noted.ts
export const retired = true;
```

Run `bounda generate` after the change, as for any module. From then on:

- **Nothing new is written.** A retired type has no builder, no `+types` and no member in the
  aggregate's events, so no command can append it.
- **A fold skips it.** `begin` and `evolve` never see it, so the aggregate's state is folded
  without what it changed, and the aggregate's [snapshots](/concepts/long-streams/#snapshots) are
  retired, as for any change to how its state is folded.
- **It is read as stored**, in whatever schema version wrote it. Its upcasters go with it:
  `bounda generate` and the start refuse `upcasts` next to a retired event, whose upcast module
  keeps only [its former names](#retiring-a-renamed-type).
- **Nothing reacts to it.** `bounda generate` refuses a process handler named after it or one of
  its former names, a policy or a projection so named that exports no `on`, and an `on` that names
  it, and boot refuses the same, and a process `config` or `correlate` that names it
  (see [conventions](/reference/conventions/#what-the-generator-refuses)). A
  [rebuild](/guides/rebuilding/) replays the stream without it. A run of a
  delayed policy whose policy no longer handles its event's type, retired or not, is dropped and
  settled, and the worker logs `delayed policy run dropped: the policy no longer handles its event`.
  A process that failed on it can still be retried or discarded: its
  [dead letter](/guides/dead-letters/#a-failed-process) names the instance.
- **Its personal data stays reachable.** What it holds sealed stays sealed under the person and
  category its envelope names, and `forget`, the [export](/personal-data/exporting/)
  and [`redact`](/personal-data/correcting/) reach it by that envelope. What it
  still holds in the clear, written before its fields were marked, is sealed by the
  [backfill](/personal-data/marking-later/) as the type was marked when it had its
  module, since no schema marks it any more.

That last point is why a type is retired one deploy after the last one that had its module. Every
start records what each type it has a module for marks personal, its person field and the category
of each field, in the store's `bounda_event_marks`, once per set of marks: a retired type is sealed
by those. A start on a [frozen tenant](/personal-data/freezing-a-tenant/) records them once
the tenant is thawed. So deploy the code that still has the module, start it once on every tenant
that holds the type, and retire it in the next deploy; when the marks of the type changed since its
events were written, let the backfill catch up first, as `personalDataBackfill.caughtUp` in
`app.getLag()` says.

### Retiring a renamed type

A type that was renamed, or took others in, keeps their names when it is retired: its module
exports only `retired`, and its upcast module only `formerly` and `merged`.

```ts
// app/domain/order/order-placed.ts
export const retired = true;
```

```ts
// app/domain/order/order-placed.upcast.ts
export const formerly = ["OrderCreated"];
```

Its events, under any of its names, are read as stored, and the marks a start recorded under any
of them seal them. Without the upcast module, the events stored as `OrderCreated` are of a type no
module names, and the start refuses the store. A type merged from two that marked a field of one
name in different categories, an address's `value` and a phone's, retires as soon as no deploy may
have left that field in the clear, as [marks that disagree](#what-a-start-refuses) says: each value
keeps the category it was sealed in.

Taking a retired type back under another name is a rename as well: delete its retired module, and
list its name in the `formerly` of the event that takes it. Once a start recorded it retired, a
start refuses an event named as it, which would read the retired events as its own, and so refuses
the code from before the retirement: roll forward. Its name comes back only in a second deploy,
renaming back the event that took it. If it was itself renamed before it was
retired, its upcast module holds its own `formerly`: move those names too, oldest first and ahead
of its name, and its `merged` into that event's `merged`, and delete that module. Every fold
applies its events again, so the aggregate's snapshots are folded again; the marks of today seal
them, and the backfill walks once more when that changes the marks it seals them by or the shape
it writes them in. A [projection](/guides/read-models/) sees them only after a
[rebuild](/guides/rebuilding/), as a new projection would. They keep the
schema versions they were stored with, so the event's upcasters must reach those: the start
refuses one written past the version this code reads, saying the upcasters of the event it is now
must reach it.

### What a start refuses

An app, a rebuild, `bounda forget-ledger prune` and `bounda forget-ledger stranded` refuse to start
on a store they cannot account for, with a `ConfigurationError` that lists every problem, one a
line:

```
The store holds events this code does not account for:
- order.OrderNoted: no module of the aggregate "order" names it. Retire it: add order-noted.ts to the aggregate, exporting only `export const retired = true`; or, if it was renamed, add "OrderNoted" to `formerly` in the <event>.upcast.ts of the event it became, or to `merged` in that of the event it was merged into
```

A type of one of the app's aggregates that no module names is one whose module was deleted, or
renamed or merged without its old name in `formerly` or `merged`: retire it, or list the name
([renaming](#renaming-an-event-type), [merging](#merging-event-types)), as the message says. A retired type is refused in the same list when its events opened streams of
an aggregate whose state `begin` sets up, since a fold that skips the event that opened a stream
leaves its state without what it began with:

```
- order.OrderOpened is retired, but it opened streams of "order", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it
```

The aggregate's state is set up by `begin` when an event of it exports `begin` now, or when a start
recorded that the retired type's module exported it: every start on a tenant open to writes
records, with each type's marks, whether its module exports `begin`, so retiring the one type whose
`begin` opened the state is refused too. A start on a frozen tenant records them only after the
thaw, on its instance's first pass since, and one on a forgotten tenant never does, so start once
on a tenant open to writes, or let that pass run, before retiring. An event opened its stream when it was the
first one there the runtime did not write, a `ScheduledCommandFailed` at its head included. During
a rolling deploy, an instance of the earlier code may open a stream with the type after the
instance that retires it started: a command on that stream fails with the same
`ConfigurationError`, whether it folds the stream from its first event or from a
[snapshot](/concepts/long-streams/#snapshots), instead of letting another event open the stream
again.

The store also records every name of each event, with the identity of the event it names and
its role there: current, former, merged or retired. A start records what changed once every check
passed: on a tenant open to writes, a frozen tenant's after the thaw, on its instance's first pass
since, and a forgotten tenant's never. It reads the store again as it records, and records nothing
over what another start recorded since that refuses its code, logging a warning instead. A name it
recorded never names another event, even one no event was ever written under, so the list starts
with every name this code gives otherwise:

```
- order.OrderCreated, order.OrderPlaced: the store holds "OrderCreated" and "OrderPlaced" as names of one event, so two events cannot take them: keep each in formerly or merged of one event, and give a new event a name the store never held; if this code is older than a rename or a merge of them, deploy the newer code: roll forward, never back
- order.OrderCreated: it takes "OrderCreated", which the store holds as a name of the event "OrderPlaced", which this code does not declare: if OrderCreated is that event renamed back, list "OrderPlaced" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back
- order.OrderContactSet: the store holds "OrderAddressSet" and "OrderPhoneSet" as names of different events: list in merged the names of an event it takes in, and in formerly only those it had itself
- order.OrderCancelled: merged takes in "OrderRejected", which the store holds as a name of the event "OrderDeclined": list "OrderDeclined" in merged too, since a merge takes in a whole event
- order.OrderNoted: "OrderNoted" was retired, so no event takes its name again: give the event another, with "OrderNoted" in its formerly if it reads the events retired under it
- order.OrderPaid: the store holds "OrderSettled" as merged into "OrderPaid", so it stays in merged: list it there, never in formerly nor as an event's name
- order.OrderPaid: the store holds "OrderPaidOut" as a name of this event itself, not of one merged into it: list it in formerly, not in merged
```

- **One event's names in two.** A name taken out of `formerly` or `merged` and given to a new
  event, or code from before a rename or a merge, which declares as two events what the store holds
  as one.
- **A name of an event left out.** An event that takes a name of another without declaring that
  one's current or retired name: a new event under a name a rename left, an event
  [renamed back](#renaming-an-event-type) without the name it leaves in `formerly`, or code from
  before the rename, which none of them can tell apart.
- **Two events in one.** `formerly` lists the names of another event: a type taken in goes in
  `merged`.
- **Part of an event merged.** `merged` lists a former name of another event without its current
  or retired one.
- **A retired name back.** An event named as a type the store recorded retired, which would read
  the retired events as its own: [take it back](#retiring-a-renamed-type) under another name.
- **A name moved between `merged` and `formerly`.** A merged name stays merged, and the event's own
  names stay its own.

During a rolling deploy, code from before a rename, a retirement or a merge is refused this way as
soon as an instance of the new code has started, which records the change, whether or not it wrote
anything: roll forward. A deploy that adds an event, reorders a `formerly` or renames an event
back leaves it be.

A retired type whose events the store holds is then checked against the marks the store recorded:

```
The store holds events of retired types this code cannot seal:
- order.OrderNoted is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it
- order.OrderNoted is retired, and its recorded marks seal values in the category "notes", which bounda.personal-data.ts neither declares nor retires: declare it again, its whole declaration with retired: true
- order.OrderNoted is retired, but its recorded marks give "note" different categories (default, notes), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: deploy once with its module declaring note, optional and marked in the category to keep, let the backfill catch up, then retire it
```

- **No marks recorded.** No start of this Bounda ran with the type's module, or only starts on a
  [frozen tenant](/personal-data/freezing-a-tenant/) whose instances have not run a pass
  since it thawed: let one run that pass, or put the module back for one deploy. Once a start
  recorded the type retired, that deploy [takes it back](#retiring-a-renamed-type) under another
  name instead, and the next retires it under that one.
- **A category dropped.** The marks seal values in a category `bounda.personal-data.ts` no longer
  declares, so nothing would say how long to keep them: [retire the
  category](/personal-data/changing-the-declaration/#retiring-a-category) instead of deleting it.
- **Marks that disagree.** Different deploys marked a field in different categories, and a deploy
  whose schema held the field without marking it, or that marked nothing of the type, may have
  left values of it in the clear, which would be sealed under whichever the store recorded, not
  under the one the last code meant. Every set of marks records the top-level fields of the
  schemas it was seen with; one an older Bounda recorded says nothing of them, so it counts as
  holding the field. A field every deploy either marked or did not hold is settled: each value of
  it was sealed as it was appended. So is one marked by the set under which a backfill walk last
  sealed the whole store, with no instance on other marks running: deploy once with the module
  declaring the field, optional and marked in the category to keep, wait for `caughtUp`, then
  retire it; once a start recorded the type retired, that deploy takes it back under another name,
  as above.

A [retired aggregate](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process)'s types, and the state of a retired
process, are checked the same way, each message saying what to deploy once: the aggregate's
modules, or the process's, under another name, in the `formerly` of its `state.ts` or its
`index.ts`, once a start recorded it retired:

```
- invoice.InvoiceSent is retired with its aggregate, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with the aggregate's modules on the frozen tenant run that pass, or deploy once with the aggregate's modules on a tenant that is not frozen, then retire the aggregate
- the process "order.refund" is retired, but no start has recorded what its state marks personal yet: a start records what the state of every process it runs marks, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its modules on the frozen tenant run that pass, or deploy once with its modules on a tenant that is not frozen, then retire it
```

The backfill, an export and a redaction check a retired type again against the marks the store
holds when they run, since a walk of other code may have recorded more since the start: on such a
problem the backfill holds its walk and logs it, and an export or a redaction is refused with the
same message, as the next start is.
