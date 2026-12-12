---
title: Changing an event's shape
description: Events are forever; their payloads are not. An upcaster module next to the event brings old ones up to date as they are read, one version at a time.
sidebar:
  order: 7
---

A stored event never changes. Its payload was written by the code of its day, and a year later
that shape may no longer be what `evolve`, your projections and your policies expect. Bounda's
answer is an **upcaster**: a pure function that takes the payload as one version stored it and
returns the payload of the next version. Upcasters live next to the event, in
`<event>.upcast.ts`, and the runtime applies them every time an old event is read.

```
app/domain/order/
  order-placed.ts           the event, as it is today
  order-placed.upcast.ts    how older payloads become today's
```

## A chain of versions

Say `OrderPlaced` has changed twice since the first orders were stored. Version 1 had a `price`
per line; version 2 renamed it to `unitPrice`; version 3, today's, added the `currency` that
multi-currency pricing needed. The upcast module holds one upcaster per change, oldest first:

```ts
// app/domain/order/order-placed.upcast.ts
import type { Event } from "./+types/order-placed";

interface PayloadV1 {
  readonly customerId: string;
  readonly lines: readonly { readonly sku: string; readonly quantity: number; readonly price: number }[];
}

interface PayloadV2 {
  readonly customerId: string;
  readonly lines: readonly { readonly sku: string; readonly quantity: number; readonly unitPrice: number }[];
}

export const upcasts = [
  // v1 → v2: `price` became `unitPrice`
  (payload: PayloadV1): PayloadV2 => ({
    customerId: payload.customerId,
    lines: payload.lines.map(({ sku, quantity, price }) => ({ sku, quantity, unitPrice: price })),
  }),
  // v2 → v3: prices gained a currency; everything sold before multi-currency was in euros
  (payload: PayloadV2) => ({
    customerId: payload.customerId,
    lines: [...payload.lines],
    currency: "EUR",
  }),
] satisfies Event.Upcasts;
```

Each upcaster turns the payload of version `n` into the payload of version `n + 1`, and only
knows those two shapes. The last one produces the payload the event has today, and the generated
types check that it does. Run `bounda generate` after adding the file, as for any module.

What an old event goes through depends on the version it was stored with:

| Stored with | Upcasters applied when it is read | Reaches `evolve` as |
| --- | --- | --- |
| `schemaVersion: 1` | both, in order | version 3 |
| `schemaVersion: 2` | the second one | version 3 |
| `schemaVersion: 3` | none | version 3 |

The next change to the payload is one more upcaster at the end of the array, from version 3 to
version 4. The existing ones stay as they are: they describe history, and history does not change.
Keep the old payload interfaces (`PayloadV1`, `PayloadV2`) in the upcast module for the same
reason, rather than deriving them from today's event.

## What the runtime does

- Every stored event carries `metadata.schemaVersion`. An event with `n` upcasters is written
  with version `n + 1`; an event that never changed shape stays at `1`.
- When an event is read, for a command, a policy, a process, a projection or a rebuild, the
  upcasters from its stored version on are applied to the payload. What reaches `evolve` and the
  handlers is always the current shape, stamped with the current version. Nothing is rewritten
  in the store, but for an event of a type that marks
  [personal data](/guides/personal-data/#marking-a-field-later): the worker rewrites it in its
  current shape, so the fields marked today are sealed under the names they have today, once no
  instance of the previous code runs.
- An event written with a version this code does not know, because a newer deploy wrote it,
  is never read in a shape this code does not know: see
  [what the runtime checks](#what-the-runtime-checks). Roll forward, never back, once new events
  exist, or once events were rewritten in a newer shape.

## What the types check

Once `<event>.upcast.ts` exists, the generated `+types` file checks every link of `upcasts`
without an annotation from you: each upcaster must accept what the one before it returns, and the
last one must return the current payload, so a change to `payload` in the event module fails to
compile until the upcast module catches up. The first upcaster may take no parameter at all, when
it ignores what was stored; a later one that takes none is refused, since it would drop what the
chain built so far. None, the first included, may ask for more than it is given, the payload and
[the event's context](#what-an-upcaster-knows-about-the-event): a context that asks for what
`UpcastContext` does not hold, or a third parameter, is refused, while one that takes only part of
it, `context?: { readonly version: number }`, is accepted.

The check needs `upcasts` to be a tuple, which `satisfies Event.Upcasts` and `as const` both make
it. A plain array, `export const upcasts = [...]`, forgets how many upcasters there are and which
comes where, so it fails typecheck, and so does an annotation (`export const upcasts:
Event.Upcasts = [...]`), which hides the links the same way.

`satisfies Event.Upcasts` types only the context: every upcaster after the first must annotate its
payload, since an unannotated one is `never` and fails the check. `as const` keeps the tuple but
widens a literal an upcaster returns (`currency: "EUR"` becomes `string`), where `satisfies` keeps
it. Annotating each step's parameter and return type, as above, also helps whoever reads the
module. The last one returns plain, mutable arrays, as the event's payload does: copy a `readonly`
array (`[...payload.lines]`) rather than passing it on.

## What an upcaster knows about the event

An upcaster gets a second argument, the context of the stored event, for a change that depends on
more than the payload:

```ts
const MULTI_CURRENCY_LAUNCH = "2024-03-01T00:00:00.000Z";

export const upcasts = [
  // v1 → v2 as above, then v2 → v3:
  (payload: PayloadV2, { timestamp }) => ({
    customerId: payload.customerId,
    lines: [...payload.lines],
    currency: timestamp < MULTI_CURRENCY_LAUNCH ? "EUR" : "USD",
  }),
] satisfies Event.Upcasts;
```

- `type`: the name it was stored under, the current one, one of its
  [former names](#renaming-an-event-type) or one of the [types merged into it](#merging-event-types),
  which tells apart the payloads of the types merged.
- `aggregateId`: the stream the event belongs to.
- `timestamp`: when it was stored, as an ISO-8601 string: compare it with another ISO string, or
  parse it with `new Date(timestamp)`.
- `version`: its position in its stream, not its schema version.

That is all of it, frozen: no metadata, so an upcaster stays a function of the event's own
history.
[Testing](/guides/testing/#history-from-an-older-version) shows how to run one end to end.

## What the runtime checks

Every append records the kind of each event it writes, its aggregate type, type and schema
version, in the store's catalogue of event types (`bounda_event_types`), in the same transaction.
A database written before the catalogue has it filled from its events when it migrates.

- **At start.** An app, a [rebuild](/guides/deployment/#rebuilding-a-read-model) and the commands
  of the CLI that open the store read the catalogue, and refuse to start, with a
  `ConfigurationError` naming each kind, while it holds an event this code does not account for:
  a schema version past the one its upcasters reach; a type of the runtime's own events, or of a
  process's lifecycle, that this Bounda does not know; or a type of one of the app's aggregates
  that no module of the aggregate names, neither an event, a [retired](#retiring-an-event-type)
  one nor a [former name](#renaming-an-event-type) of either; or the streams of an aggregate, or the
  instances of a process, that no aggregate or process of the code names, current,
  [former or retired](#renaming-an-aggregate-or-a-process), once for each. A former name is
  measured against the event it became: its schema versions against that event's upcasters.
- **While it runs.** An event newer code wrote after the start, in a schema version past this
  code's or of a type it has no module for, is never read in a shape it does not know: every read
  that meets it rejects with a [`SchemaAheadError`](/reference/errors/#codes), `SCHEMA_AHEAD`.
  - A command fails, and the hosts answer 503: the same request passes on an instance that runs
    the newer code.
  - A policy, a process, a notice to a recipient, a scheduled command, a deadline and a delayed
    policy try again every `dispatcher.backoff.baseDelay`, spending none of their attempts, and
    are never given up or dead-lettered for it.
    Retrying a dead letter by hand rejects, and the letter stays `failed`.
  - A projection, and every other subscriber, stops before the event: the events before it go
    through, its lag shows where it waits, and its last failure names the event.
  - A rebuild stops, keeping what it built for the next one; an export stops whole, never in part.
  - Nothing rewrites it in place: neither the backfill of personal data, a redaction nor a
    reseal of keys.
- **An event no Bounda wrote.** One this code cannot read whose kind the catalogue does not hold
  was written by something other than Bounda: reads reject with a `ConfigurationError` instead.
- **An upcaster that throws.** An event its upcaster throws on, or the state of a process
  instance its `state.upcast.ts` throws on, fails what takes it, as an error of its own would, and
  nothing else:
  - A command on its stream rejects with what the upcaster threw.
  - A projection, and every other subscriber, that takes the event stops before it and tries it
    again on its back-off; its lag and its last failure name it. One that does not take it reads
    past it.
  - A policy or a process that takes it retries it and dead-letters it as when its handler
    throws, and carries on with its other events. An instance whose state cannot be read fails
    its next step so, and parks what comes for it after; the other instances carry on. Its letter
    is sealed under whom the state was stored naming, or under the instance when that was nobody
    and the state's marks now mark personal data. Nothing else reads such a state: an export
    that meets it rejects with what the upcaster threw.
  - An event a process finds its instance by reading, through `correlate` or the id field, cannot
    tell it which instance to fail: the processes stop before it, as a projection does, until
    code whose upcaster reads it runs, and then take it in order.
  - The [backfill of personal data](/guides/personal-data/#marking-a-field-later) leaves the
    event, or the lifecycle event that carries the state, as stored, seals the fields its marks
    name in that shape, carries on with the rest of the store, and writes it in its current shape
    once code whose upcaster reads it runs.
  - Retrying the dead letter once code whose upcaster reads it runs goes through.

An event of a type its aggregate [retired](#retiring-an-event-type) is read as stored, in whatever
schema version wrote it.

An upcaster reads `null` where a field marked personal was forgotten or redacted. An app, a
rebuild and the forget ledger's prune try every upcaster of an event that marks personal data,
under each name it may be stored under and from each schema version, and refuse with a
`ConfigurationError` one that throws once such a field is `null`, alone or with those a forgetting
of the person or of some of their categories, or a redaction, leaves `null` with it, where it reads
the field's other values, values that take any read or, for one that checks what it reads, plain
text or a plain number, naming the event, the upcaster and the fields:

```text
An upcaster must read null in every field marked personal, as forgetting a person or redacting a field leaves it there, or every event it reads fails once forgotten. Make these read null:
- customer.EmailGiven: its upcaster from version 1 throws when "email" is null in an event stored in version 1
```

Read `null` there, as `email?.toLowerCase() ?? null` does. A field counts as personal where the
event marks it today or code that ran on the store marked it, so one personal in one version and
not in another is tried in both. [What boot refuses](/reference/conventions/#what-boot-refuses)
says which upcasters the start cannot judge.

## When to write one, and when not to

- **A field renamed, split, merged or re-typed**: an upcaster.
- **A new optional field**: nothing. Old payloads simply lack it; `begin` or `evolve` reads
  `undefined`.
- **A new required field**: an upcaster that fills it with the value the old world implied, like
  `currency: "EUR"` above.
- **Something that was never in the payload and cannot be derived**: not an upcaster. Introduce a
  new event type and keep handling the old one; upcasters transform, they do not invent.
- **An event the domain no longer records**: not an upcaster either. [Retire](#retiring-an-event-type)
  its type.
- **A type renamed**: its former name in `formerly`, next to the upcasters, if any
  ([renaming an event type](#renaming-an-event-type)). **Two types that now record one thing**:
  the names of the one taken in, in `merged`, and an upcaster that tells their payloads apart
  ([merging event types](#merging-event-types)).

Upcasters are cheap but not free: they run on every read of an old event. An aggregate with
thousands of old events re-runs the chain on every command, unless it takes
[snapshots](/concepts/long-streams/#snapshots), which fold the old events once, and a rebuild runs
it over the whole global stream once. Adding an upcaster retires the aggregate's snapshots, as any
change to how its state is folded does.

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
  [marks of personal data](/guides/personal-data/#renamed-event-types) for as long as the event
  lives, so no rename erases the answers remembered for
  [idempotent commands](/guides/idempotent-commands/) nor sends the
  [backfill](/guides/personal-data/#marking-a-field-later) to walk the store again: not the first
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
name cannot tell it was renamed: it answers [`SCHEMA_AHEAD`](#what-the-runtime-checks), as for
any type newer code wrote. Its restart is refused once an instance of the new code has started,
whether or not it wrote anything: that start records the rename, and the earlier code takes the old
name without the new one, as a new event under the old name would. Roll forward
([deploying a change to events](/guides/deployment/#deploying-a-change-to-events)). The code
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
  whose [marks of personal data](/guides/personal-data/#renamed-event-types) are named after it,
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
  [rebuild](/guides/deployment/#rebuilding-a-read-model) replays the stream without it. A run of a
  delayed policy whose policy no longer handles its event's type, retired or not, is dropped and
  settled, and the worker logs `delayed policy run dropped: the policy no longer handles its event`.
  A process that failed on it can still be retried or discarded: its
  [dead letter](/guides/dead-letters/#a-failed-process) names the instance.
- **Its personal data stays reachable.** What it holds sealed stays sealed under the person and
  category its envelope names, and `forget`, the [export](/guides/personal-data/#exporting-a-persons-data)
  and [`redact`](/guides/personal-data/#correcting-a-persons-data) reach it by that envelope. What it
  still holds in the clear, written before its fields were marked, is sealed by the
  [backfill](/guides/personal-data/#marking-a-field-later) as the type was marked when it had its
  module, since no schema marks it any more.

That last point is why a type is retired one deploy after the last one that had its module. Every
start records what each type it has a module for marks personal, its person field and the category
of each field, in the store's `bounda_event_marks`, once per set of marks: a retired type is sealed
by those. A start on a [frozen tenant](/guides/personal-data/#freezing-a-tenant) records them once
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
[rebuild](/guides/deployment/#rebuilding-a-read-model), as a new projection would. They keep the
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
  [frozen tenant](/guides/personal-data/#freezing-a-tenant) whose instances have not run a pass
  since it thawed: let one run that pass, or put the module back for one deploy. Once a start
  recorded the type retired, that deploy [takes it back](#retiring-a-renamed-type) under another
  name instead, and the next retires it under that one.
- **A category dropped.** The marks seal values in a category `bounda.personal-data.ts` no longer
  declares, so nothing would say how long to keep them: [retire the
  category](/guides/personal-data/#retiring-a-category) instead of deleting it.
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

A [retired aggregate](#retiring-an-aggregate-or-a-process)'s types, and the state of a retired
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

## A process's state

A process keeps its state in its own lifecycle events, and parses it with its `state` schema
whenever it loads an instance
([a process's state on load](/guides/reacting-to-events/#which-instance-an-event-reaches)), so a
field added with a default and a field taken out are read with no upcaster. A field renamed or
retyped takes `state.upcast.ts` in the process directory, the history of the state as an upcast
module is of a payload. Say `order-payment` counted its reminders as `reminderCount` before
calling it `reminders`:

```ts
// app/domain/order/processes/order-payment/state.upcast.ts
import type { Process } from "./+types/index";

interface StateV1 {
  readonly reminderCount: number;
  readonly nextReminder: string | null;
  readonly paymentDeadline: string | null;
  readonly paidAt: string | null;
}

export const upcasts = [
  // v1 → v2: `reminderCount` became `reminders`
  ({ reminderCount, ...state }: StateV1) => ({ ...state, reminders: reminderCount }),
] satisfies Process.StateUpcasts;
```

It works as an event's chain does:

- `ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and `ProcessTimedOut`, the lifecycle
  events that carry the state, are written with the state's schema version, its upcasters plus
  one. Loading an instance runs each stored state through the upcasters from its version on, then
  through `state`.
- The last upcaster returns the state as `state` takes it, so a field with a default may be left
  out, and the generated `+types` check every link as they do an event's
  ([what the types check](#what-the-types-check)), with `satisfies Process.StateUpcasts`.
- [The context](#what-an-upcaster-knows-about-the-event) is the lifecycle event's: `type` is
  `ProcessStarted` or another of the four, `aggregateId` the instance's id.
- The upcasters run after the state is decrypted, so one that reads a field marked personal takes
  `null` there, as forgetting the person leaves it, and boot refuses one it can tell does not
  ([personal data in a process's state](/guides/personal-data/#in-a-processs-state)).
- Beside `upcasts`, the module exports only [`deadlines`](#renaming-a-deadline): the lifecycle
  events are the runtime's, so there is no type to rename, merge or retire, and the generator
  refuses any other export, such as `formerly`, `merged` and `retired`; the process itself is
  [renamed](#renaming-an-aggregate-or-a-process) and
  [retired](#retiring-an-aggregate-or-a-process) in its `index.ts`. Boot refuses a
  `state.upcast.ts` for a process without `state`.
- A state written in a version past this code's is never read: a start refuses a store that holds
  one, naming the process, and one newer code wrote after the start makes the step that meets it
  wait with [`SCHEMA_AHEAD`](#what-the-runtime-checks), spending none of its attempts. The
  instances of a [retired process](#retiring-an-aggregate-or-a-process) are read as stored,
  whatever their version.

A rolling deploy has older code load states newer code wrote. With one upcaster more, older code
sees a version past its own and waits for the deploy. Without one, it parses them with its own
`state`: what that refuses fails the step with `VALIDATION_FAILED`, which holds the instance, and
what it does not declare is dropped when it writes the state again. So a change older code must
not handle, a field retyped or one added that it would drop, takes an upcaster too, even one that
only fills in a value.

A change to what the process does, rather than to the shape of what it keeps, is not an upcaster:
upcasters transform the state, not the steps an instance took. Write a new process for the new
flow.

### Renaming a deadline

A [deadline](/guides/reacting-to-events/#deadlines) is a field of the state, so renaming it takes
an upcaster as any field does, and its `at-<field>.ts` is renamed with it. The lifecycle events
also name a deadline outside the state, the one an instance reached and the one a step failed on,
and `deadlines` says what each name a deadline had before is now. Say `nextReminder` became
`followUp`, and `at-next-reminder.ts` became `at-follow-up.ts`:

```ts
export const upcasts = [
  // v1 → v2 as above, then v2 → v3: `nextReminder` became `followUp`
  ({ nextReminder, ...state }: StateV2) => ({ ...state, followUp: nextReminder }),
] satisfies Process.StateUpcasts;

export const deadlines = { nextReminder: "followUp" } satisfies Process.RenamedDeadlines;
```

- An instance reads a deadline reached or failed under a former name as the one it has now,
  whatever version wrote it: a deadline reached at a moment is not reached there again, and a
  failed one is retried from its dead letter through `at-follow-up.ts`. The moment itself comes
  from the state, and so does the step a deadline reached is caused by.
- A deadline renamed twice names both its former names, `{ reminder: "followUp", nextReminder:
  "followUp" }`, never one onto the other.
- A name stays in `deadlines` as long as an instance may hold a deadline reached or failed under
  it: taken out, those are read under the old name again, and a deadline reached under it can run
  again.
- Boot refuses a target that is no `deadline()` of the state now, a former name that is one, and
  `timeout`, which keeps its name; the generated `+types` refuse the same.

## Scheduled commands

A command dispatched with [`delay`](/guides/reacting-to-events/#delaying-a-command) waits in the
scheduler, and one that gave up waits in a [dead letter](/guides/dead-letters/), both with the
payload the code of their day wrote and under the name the command had then. A command whose payload
changes shape, or that is renamed, while some are stored takes `commands/<command>.upcast.ts`, next
to it: `upcasts`, its schema history, `formerly`, the names it was stored under before, or both. Say
`SettleOrder`, which took a `paymentReference`, became `PayOrder`, which takes a `reference` and
names its order:

```ts
// app/domain/order/commands/pay-order.upcast.ts
import type { Command } from "./+types/pay-order";

interface PayloadV1 {
  readonly method: "card" | "transfer";
  readonly paymentReference: string;
}

export const formerly = ["SettleOrder"];

export const upcasts = [
  // v1 → v2: `paymentReference` became `reference`, and the payload names its order
  (payload: PayloadV1, { aggregateId }) => ({
    orderId: aggregateId,
    method: payload.method,
    reference: payload.paymentReference,
  }),
] satisfies Command.Upcasts;
```

It works as an event's upcast module does:

- **The version.** A command with `n` upcasters is scheduled with schema version `n + 1`, which its
  entry keeps, and its dead letter too, as `schemaVersion`, beside `scheduledAt`. When it runs, from
  the scheduler or by `deadLetters.retry`, its payload goes through the upcasters from that version
  on, then through the command's `payload` schema, as a payload its caller gives does. A letter
  lists its payload as stored, with its `schemaVersion`, under the command's current name.
- **The last upcaster returns the payload as the caller gives it**, the input of `payload`: a field
  with a default may be left out, and the schema's transforms run after it. The generated `+types`
  check every link as they do an event's ([what the types check](#what-the-types-check)), against
  `satisfies Command.Upcasts`.
- **The context** is the stored command's, a `CommandUpcastContext`: `type`, the name it was stored
  under, the current one or one of its `formerly`; `aggregateId`, the aggregate it was sent to; and
  `timestamp`, when it was scheduled, as an ISO-8601 string. For an entry scheduled before Bounda
  kept that, it is when the command was due, and for a letter filed before, when it was
  dead-lettered. Nothing else, no metadata.
- **`formerly`** lists the names the command was stored under, oldest first: command types,
  `SettleOrder` for `settle-order.ts`, written as string literals, as an event's are, each once.
  `app.commands` is one namespace, so none is the name of a command of the app now, of any
  aggregate, nor one another command lists; `bounda generate` and the start refuse it otherwise, in
  the same words. Renaming the file, `settle-order.ts` to `pay-order.ts`, renames the command, so
  the code that sends it, `commands.payOrder(…)`, uses the new name.
- **Nothing else.** The module exports `upcasts`, `formerly` or both: commands are never merged nor
  retired, so `merged` and `retired` are refused. A command the domain no longer sends is deleted
  with its module.
- **A renamed command stays one command.** The store records each command's names with the identity
  they share, the first name of its `formerly` at the first start that records them, in
  `bounda_lineage_names`, as it does an event's. So an answer remembered under an
  [`idempotencyKey`](/guides/idempotent-commands/) replays under the new name, a rename alone
  changes none of its [marks of personal data](/guides/personal-data/#in-a-commands-payload), and a
  reaction retried across the rename gives the commands it sends the same ids: a handler's
  `idempotencyKey` and a delayed command's place in the scheduler stay the same. A start refuses
  code that gives a name the store recorded for one command to another, saying what to do, as it
  does for an event's ([what a start refuses](#what-a-start-refuses)).
- **The current name, the current shape.** Dead letters, `ScheduledCommandFailed` and the commands
  `PersonalDataForgotten` and `PersonalDataRedacted` name are handed out under the command's current
  name. A person's and a tenant's [export](/guides/personal-data/#exporting-a-persons-data) hand a
  stored command out in its current shape too, a redaction judges it in that shape, and the
  [backfill](/guides/personal-data/#marking-a-field-later) rewrites one of a command that marks
  personal data in it. Nothing else rewrites the store.

The upcasters run whenever one of those reads a stored command, as well as when it runs: keep them
pure, as an event's.

With no upcaster, a command whose schema changed reads what is stored as it is: what its schema
refuses ends, when it comes due, in a dead letter with `VALIDATION_FAILED`, which a retry fails
again until an upcaster brings it to the current shape. So a change to a command's payload while
some are stored takes an upcaster, even one that only fills in a value; a field added optional, or
with a default, needs none. A command deleted leaves its stored commands to no code: each ends in a
dead letter with `NOT_FOUND` when it comes due. Delete a command once none of it waits, or discard
its letters.

A rolling deploy has the previous code meet commands the new one scheduled. It never runs one in a
shape it does not know: one in a schema version past its own, under a new name the store records for
one of its commands, or under a name the store recorded after it started, waits in the scheduler,
spending none of its attempts and filing no letter, until an instance of the new code runs it;
`deadLetters.retry` rejects with [`CommandAheadError`](/reference/errors/#codes) (`SCHEMA_AHEAD`)
and leaves the letter `failed`, a person's or a tenant's export fails whole, and a host answers 503.
Its restart is refused once an instance of the new code that renames a command has started, as for
an event's rename; restarted after a deploy that only adds a command, it takes that command for a
deleted one, and files a dead letter for each it meets, which the new code retries. The new code
runs what the previous code still schedules under the old name, in any version its upcasters cover.
Without an upcaster, the previous code reads what the new code scheduled with its own schema, and
what that refuses ends in a dead letter: so a change the previous code must not run takes an
upcaster too. Roll forward ([deploying a change to
events](/guides/deployment/#deploying-a-change-to-events)).

## Renaming an aggregate or a process

Every stream carries the name of its aggregate, and every instance of a process the names of its
aggregate and its own. To rename the aggregate `order` to `purchase`, rename its folder and list
the name it had in `formerly`, in its `state.ts`, with the field its commands read the id from:

```ts title="app/domain/purchase/state.ts"
export const initialState = { status: "new" };
export const aggregateId = "orderId";
export const formerly = ["order"];
```

Without `aggregateId`, its commands would read the id from `purchaseId` from now on, so `bounda
generate` and a start refuse a `formerly` without it. A `state.ts` without `initialState` keeps the state
[inferred](/guides/project-layout/). A process is renamed the same way: rename its folder and
export `formerly` from its `index.ts`, with the keys it had (`formerly = ["orderPayment"]`).

- **The streams stay where they are.** The store keeps each stream, its snapshot, its kinds of
  event and their [marks](/guides/personal-data/) under the identity of its lineage, and every
  command, handler and projection sees it under the name it has now: no event is rewritten. The
  identity is the name the streams were first stored under: the first start that records the
  lineage takes the one of its names the store already holds streams under, a process's by the
  streams of its instances, or the first name in `formerly` while it holds none, and every later
  start keeps it. Code from before the rename, still running during a rolling deploy, writes the
  same streams, and the store serialises the two as it does any two writers of one stream.
- **The same rules as for events.** `formerly` lists the names oldest first, as camelCase keys
  (`order`, `orderPayment`); a name is current or former, never both; two aggregates, or two
  processes of one aggregate, never claim one; a retired one's name is not taken again, nor is a
  process's former or retired key by a policy of its aggregate. `bounda generate` and a start
  refuse the same, in the same words.
- **A process keeps its state's history.** Its [`state.upcast.ts`](#a-processs-state) moves with
  its folder and reads every state its instances stored under a key the process had, whatever
  version wrote it.
- **Reactions carry on.** What a policy or a process has done is kept under the identity of its
  lineage too: the events it has handled, its idempotency keys, its deadlines, its delayed runs and
  its dead letters. None runs twice across the rename, and none is lost. Dead letters and
  remembered answers are handed out under the names of now, and `deadLetters.list({ handler })`
  takes the handler's name of now. A policy, a projection or a process handler names the aggregate
  it reacts to as it is now: `bounda generate` refuses a folder named after a name it had.
- **Its commands carry on.** A command's names are the app's, not its aggregate's, so the rename
  leaves each command its [identity](#scheduled-commands), and a command renamed in the same
  deploy keeps its own: one scheduled or dead-lettered before runs after it, under the names of
  now, and its remembered answers and its marks stay the same.
- **Snapshots and personal data too.** The aggregate's
  [snapshot subscriber](/concepts/long-streams/#snapshots) keeps how far it read under the
  identity, and the lag, `status()`, `subscriberFailures` and the exports name it
  `snapshot:purchase`; `subscriberFailures.get` takes either name. A redaction, its scrub and its
  entry in the [forget ledger](/guides/personal-data/#renamed-event-types) name each stream as the
  store keeps it, so code from before the rename reads them, and are handed out under the names of
  now.
- **Rolling forward.** The first start of the renamed code records the rename. Code from before
  it then refuses to start, as it does after a rename of an event type: deploy the newer code. A
  backup taken before the rename restores as it is: its streams are read under the names they
  were stored under.
- **Two sets of streams stay two.** A store that has recorded no name of the aggregate yet but
  holds streams under two of them, as a folder renamed without `formerly` under an earlier Bounda
  leaves it, holds the streams of two aggregates, and a start refuses to read them as one:
  `purchase: the store holds streams under "order" and "sale", and has recorded no name of this
  aggregate: they are the streams of different aggregates, not of one renamed`, saying to take out
  of `formerly` the name whose streams it does not read and to
  [retire](#retiring-an-aggregate-or-a-process) the aggregate of that name. A rebuild and
  `bounda forget-ledger` refuse it too, and a process whose instances the store holds under two of
  its keys the same way.

## Retiring an aggregate or a process

An aggregate the domain no longer has keeps its stored events. Empty its folder but for its
`state.ts`, exporting only `retired`, and `formerly` if it was renamed:

```ts title="app/domain/invoice/state.ts"
export const retired = true;
```

Its events stay in the store, read as stored, and nothing folds, projects or reacts to them: a
policy, a projection or a process handler in a folder named after it is refused. A process is
retired the same way, its folder holding only an `index.ts` that exports `retired`, with no
`state.upcast.ts`: its instances' states are read as stored too, whatever version of the state
wrote them. A start refuses the streams of an aggregate, and the instances of a process, that no
aggregate or process of the code names, rather than skipping them:

```
- the store holds streams of the aggregate "invoice", which no aggregate of this code names. Retire it: keep app/domain/invoice/ with only a state.ts exporting `export const retired = true`; or, if it was renamed, add "invoice" to `formerly` in the state.ts of the aggregate it became; or, if newer code added it, deploy that code: roll forward, never back
```

So code from before a deploy that adds an aggregate or a process refuses to start once the newer
code wrote to it: roll forward.

What was in flight when it was retired ends visibly: a command scheduled for the aggregate ends,
once due, in a `scheduled` [dead letter](/guides/dead-letters/) with `NOT_FOUND`, as one of a
[deleted command](#scheduled-commands) does, since commands are never retired; a deadline of a retired process's
instance is cancelled when it comes due, with a warning in the log naming the process and the
instance; and a retired process's dead letters can only be discarded, since `retry` refuses them,
saying the process is retired. Neither keeps a start from retiring the process.

A retired aggregate's events, and the state of a retired process's instances, keep their personal
data under the same guarantees as a [retired event type's](/guides/personal-data/#marking-a-field-later):
they are sealed, exported and redacted by the marks the store recorded while code had their
modules, and a start refuses to retire one whose events the store holds before any start recorded
those marks, as it refuses a retired event type.

## Guarding what the store holds

Everything above is tested with history you write by hand, which is the history you remembered. The
store holds the history that happened. Capture samples of it into a file you commit, and a test
fails when today's upcasters and schemas can no longer read one.

```bash
bounda samples capture
```

It starts the app as the other commands do, reads the store, and writes `stored-samples.json` under
the project's root (`--output` names another file). For each event type, process state and
scheduled command, at each schema version the store holds, it keeps up to `--per-version` samples
(5 by default) of distinct shapes. Two samples have the same shape when they have the same keys
and the same kind of value under each, at every depth; a null and a present value differ, and so do
an empty array and a filled one. Oldest first, so the shapes old code wrote are not crowded out.
Retired types and the runtime's own events are left out, and so is metadata. The names are kept as stored, so a renamed type is checked through its lineage.

The file is meant to be committed, so capture removes what it can tell is personal, and no more:

- Every value today's marks make personal becomes `null`, as it reads once its person is
  forgotten: a sealed one, and one still in the clear because it was written before its field was
  marked and the [backfill](/guides/personal-data/#marking-a-field-later) has not sealed it yet,
  whether in a field of that name or, in a record stored in an older shape, in one its upcasters
  carry into a personal field, which the check then hands them as `null`. A record stored in an
  older shape that its upcasters cannot bring to the current one, where its type marks a field,
  comes out with every value `null` but the ids of the persons it names, since nothing tells which
  of them a personal field takes; the check reports the upcaster that throws on it, unless it reads
  those `null`s. A field you mark leaves the file from the next capture, without waiting for the
  backfill.
- Every value exactly equal to an id of a person the record names (the event's `person`; whom
  today's marks name by its `person` field or its aggregate id, in the shape it is stored in or the
  one its upcasters bring it to; for a scheduled command, also whoever its sealed fields belong to)
  is replaced, wherever it stands as a whole value: in a payload, in a state or as an aggregate id.
  A string id gets a stand-in of the same form, the same one across the file: digits stay digits,
  letters keep their case, separators stay, a tag of one to eight lowercase letters and `_` (`cus_`)
  stays when the rest is at least twelve letters and digits with both cases, a cuid keeps its
  leading `c`, a UUID, ULID or hex id keeps its alphabet, a TypeID its prefix and alphabet, and a
  UUID its version and variant. A number id becomes its ordinal.
- Everything else is kept as written: values in the clear, which you declared not personal, an id
  inside a longer string, and the id of a person the record does not name. If one is more than you
  want committed, [mark it personal](/guides/personal-data/#marking-a-field-later). Look over the
  file before you commit it.

Then check it in a test:

```ts
import { checkStoredSamples } from "@bounda-dev/core/testing";
import { expect, it } from "vitest";
import samples from "../stored-samples.json" with { type: "json" };
import { registry } from "../.bounda/registry.ts";

it("reads everything the store held", () => {
  expect(checkStoredSamples({ registry, samples })).toEqual([]);
});
```

The check builds the aggregates from the registry without starting an app, brings each sample to
today's shape with the app's own upcasters, and validates it against the current schema, taking
personal fields as nullable since the file holds them as `null`. It throws when the file is not one
`bounda samples capture` wrote. Each problem names what failed:

| `reason` | Meaning |
| --- | --- |
| `unknown` | The code declares nothing a sample was stored under: a type removed without being retired, or an aggregate or process gone without being retired; retired types, aggregates and processes have their events and process states read as stored and pass, but a scheduled command of a retired aggregate is still `unknown`, since no code can run it |
| `ahead` | The sample's schema version is past what the code reads, as an event newer code wrote |
| `upcast` | An upcaster threw on it |
| `schema` | The upcast result no longer satisfies the current schema; `path` names the field |

Each problem also carries:

- `kind`: `event`, `processState` or `scheduledCommand`.
- `aggregateType`: absent for a scheduled command, which belongs to none.
- `type`: the event type or the command type, and the process name for a process state.
- `schemaVersion`, and `index`, the sample's position in its own list of the file (`events`,
  `processStates` or `scheduledCommands`).
- `message`.

Capture again when the store has gained versions or shapes worth guarding, and review the diff of
the file as you would a change of code.

`app.captureStoredSamples({ perVersion })` is what the command calls, and `serializeStoredSamples`
from `@bounda-dev/core` is what writes the file.

### On Cloudflare

The CLI cannot open a Durable Object's store, so the object captures its own samples:
`captureStoredSamples(stub, { perVersion })` from `@bounda-dev/cloudflare` resolves to the text of
the same file, redacted the same way. Answer it from a route of your own Worker, behind your own
authentication, as you would [`status()`](/adapters/cloudflare/#the-http-api); `createWorker`
serves no operator route:

```ts
import { captureStoredSamples, tenantStub } from "@bounda-dev/cloudflare";
import config from "../bounda.config.ts";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/admin/stored-samples") {
      await requireOperator(request); // your authentication
      const tenant = url.searchParams.get("tenant") ?? "default";
      const samples = await captureStoredSamples(tenantStub({ config, env, tenant }));
      return new Response(samples, { headers: { "content-type": "application/json" } });
    }
    // the rest of your Worker
  },
} satisfies ExportedHandler<Env>;
```

Then save what it answers into the file you commit:

```bash
curl --fail -H "authorization: Bearer $OPERATOR_TOKEN" -o stored-samples.json \
  "https://<your-worker>/admin/stored-samples?tenant=acme"
```

Each object is one tenant's store: capture the tenants whose history you want guarded. The check
itself runs anywhere, given the file.

## What is not covered yet

- **Moving an event type to another aggregate.** `formerly` renames a type within its aggregate,
  and `merged` merges types within it: its events stay in the streams of the aggregate that wrote
  them, and another aggregate's `formerly` or `merged` cannot take them.
- **Moving a process to another aggregate.** A process's `formerly` names the keys it had within
  its aggregate: moved to another, it is a new process there, and the instances of the one it was
  stay with its aggregate, to [retire](#retiring-an-aggregate-or-a-process) there.
