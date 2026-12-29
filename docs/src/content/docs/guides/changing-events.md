---
title: Changing an event's shape
description: Events are forever; their payloads are not. An upcaster module next to the event brings old ones up to date as they are read, one version at a time.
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
  [personal data](/personal-data/marking-later/): the worker rewrites it in its
  current shape, so the fields marked today are sealed under the names they have today, once no
  instance of the previous code runs. What the current schema does not declare is not written, so it
  is gone from the store then: keep in the schema any field you still need.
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
  [former names](/guides/renaming-events/#renaming-an-event-type) or one of the [types merged into it](/guides/merging-events/#merging-event-types),
  which tells apart the payloads of the types merged.
- `aggregateId`: the stream the event belongs to.
- `timestamp`: when it was stored, as an ISO-8601 string: compare it with another ISO string, or
  parse it with `new Date(timestamp)`.
- `version`: its position in its stream, not its schema version.

That is all of it, frozen: no metadata, so an upcaster stays a function of the event's own
history.
[Testing](/guides/testing-old-history/) shows how to run one end to end.

## What the runtime checks

Every append records the kind of each event it writes, its aggregate type, type and schema
version, in the store's catalogue of event types (`bounda_event_types`), in the same transaction.
A database written before the catalogue has it filled from its events when it migrates.

- **At start.** An app, a [rebuild](/guides/rebuilding/) and the commands
  of the CLI that open the store read the catalogue, and refuse to start, with a
  `ConfigurationError` naming each kind, while it holds an event this code does not account for:
  a schema version past the one its upcasters reach; a type of the runtime's own events, or of a
  process's lifecycle, that this Bounda does not know; or a type of one of the app's aggregates
  that no module of the aggregate names, neither an event, a [retired](/guides/retiring-events/#retiring-an-event-type)
  one nor a [former name](/guides/renaming-events/#renaming-an-event-type) of either; or the streams of an aggregate, or the
  instances of a process, that no aggregate or process of the code names, current,
  [former or retired](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process), once for each. A former name is
  measured against the event it became: its schema versions against that event's upcasters.
- **While it runs.** An event newer code wrote after the start, in a schema version past this
  code's or of a type it has no module for, is never read in a shape it does not know: every read
  that meets it rejects with a [`SchemaAheadError`](/reference/errors/#schema_ahead), `SCHEMA_AHEAD`.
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
  - The [backfill of personal data](/personal-data/marking-later/) leaves the
    event, or the lifecycle event that carries the state, as stored, seals the fields its marks
    name in that shape, carries on with the rest of the store, and writes it in its current shape
    once code whose upcaster reads it runs.
  - Retrying the dead letter once code whose upcaster reads it runs goes through.

An event of a type its aggregate [retired](/guides/retiring-events/#retiring-an-event-type) is read as stored, in whatever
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
not in another is tried in both. [What boot refuses](/reference/conventions/checks/#an-upcaster-that-cannot-read-null)
says which upcasters the start cannot judge.

## When to write one, and when not to

- **A field renamed, split, merged or re-typed**: an upcaster.
- **A new optional field**: nothing. Old payloads simply lack it; `begin` or `evolve` reads
  `undefined`.
- **A new required field**: an upcaster that fills it with the value the old world implied, like
  `currency: "EUR"` above.
- **Something that was never in the payload and cannot be derived**: not an upcaster. Introduce a
  new event type and keep handling the old one; upcasters transform, they do not invent.
- **An event the domain no longer records**: not an upcaster either. [Retire](/guides/retiring-events/#retiring-an-event-type)
  its type.
- **A type renamed**: its former name in `formerly`, next to the upcasters, if any
  ([renaming an event type](/guides/renaming-events/#renaming-an-event-type)). **Two types that now record one thing**:
  the names of the one taken in, in `merged`, and an upcaster that tells their payloads apart
  ([merging event types](/guides/merging-events/#merging-event-types)).

Upcasters are cheap but not free: they run on every read of an old event. An aggregate with
thousands of old events re-runs the chain on every command, unless it takes
[snapshots](/concepts/long-streams/#snapshots), which fold the old events once, and a rebuild runs
it over the whole global stream once. Adding an upcaster retires the aggregate's snapshots, as any
change to how its state is folded does.

## What is not covered yet

- **Moving an event type to another aggregate.** `formerly` renames a type within its aggregate,
  and `merged` merges types within it: its events stay in the streams of the aggregate that wrote
  them, and another aggregate's `formerly` or `merged` cannot take them.
- **Moving a process to another aggregate.** A process's `formerly` names the keys it had within
  its aggregate: moved to another, it is a new process there, and the instances of the one it was
  stay with its aggregate, to [retire](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process) there.
