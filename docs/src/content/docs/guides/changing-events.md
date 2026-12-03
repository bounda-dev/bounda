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
  (payload: PayloadV2) => ({ ...payload, currency: "EUR" }),
] satisfies Event.Upcasts;
```

Each upcaster turns the payload of version `n` into the payload of version `n + 1`, and only
knows those two shapes. The last one produces the payload the event has today, and
`Event.Upcasts` checks that it does. Run `bounda generate` after adding the file, as for any
module.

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

The types keep you honest in one direction: the last upcaster must return the current payload, so
a change to `payload` in the event module fails to compile until the upcast module catches up.
They do not check the links in between: `Event.Upcasts` does not verify that each upcaster accepts
what the previous one returns. Annotating every step's parameter and return type, as above, is
what keeps the chain straight.

## What the runtime checks

Every append records the kind of each event it writes, its aggregate type, type and schema
version, in the store's catalogue of event types (`bounda_event_types`), in the same transaction.
A database written before the catalogue has it filled from its events when it migrates.

- **At start.** An app, a [rebuild](/guides/deployment/#rebuilding-a-read-model) and the commands
  of the CLI that open the store read the catalogue, and refuse to start, with a
  `ConfigurationError` naming each kind, while it holds an event this code cannot read: a schema
  version past the one its upcasters reach, or a type of the runtime's own events, or of a
  process's lifecycle, that this Bounda does not know.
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

A kind of event the catalogue held at the start whose module the code no longer has is read as
stored, as before the catalogue: see [what is not covered yet](#what-is-not-covered-yet).

## When to write one, and when not to

- **A field renamed, split, merged or re-typed**: an upcaster.
- **A new optional field**: nothing. Old payloads simply lack it; `begin` or `evolve` reads
  `undefined`.
- **A new required field**: an upcaster that fills it with the value the old world implied, like
  `currency: "EUR"` above.
- **Something that was never in the payload and cannot be derived**: not an upcaster. Introduce a
  new event type and keep handling the old one; upcasters transform, they do not invent.

Upcasters are cheap but not free: they run on every read of an old event. An aggregate with
thousands of old events re-runs the chain on every command, unless it takes
[snapshots](/concepts/long-streams/#snapshots), which fold the old events once, and a rebuild runs
it over the whole global stream once. Adding an upcaster retires the aggregate's snapshots, as any
change to how its state is folded does.

## What is not covered yet

- **Renaming or removing an event type.** Upcasters change the payload, not the type. A stored
  event whose module is gone still fails to fold; keep the module, even if its `evolve` changes
  nothing (`() => ({})`).
- **Renaming or retyping a field of a process state.** A process keeps its state in its own
  lifecycle events and parses it with its `state` schema whenever it loads an instance, so a field
  added with a default and a field taken out need nothing. A renamed or retyped field has no
  upcaster yet: a stored state the schema refuses fails the steps that reach it
  ([a process state on load](/guides/reacting-to-events/#which-instance-an-event-reaches)). A
  `state.upcast.ts` in the process directory is the natural extension when it is needed.
