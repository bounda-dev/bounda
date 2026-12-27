---
title: Events and state
description: "An event is a file: what it records, and what it changes in the state of its aggregate."
---

An event is a file at the root of its aggregate, named in the past tense. `payload` says what it
records. `begin`, in the event that opens the aggregate, and `evolve`, in those that follow, say
what it changes in the state its commands decide on:

```ts
// app/domain/order/order-placed.ts
import type { Event } from "./+types/order-placed";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ customerId: notPersonal(z.string()), total: z.number().positive() });

export const begin = ({ event }: Event.BeginArgs) => ({
  status: "placed" as const,
  customerId: event.payload.customerId,
  total: event.payload.total,
});
```

```ts
// app/domain/order/order-paid.ts
import type { Event } from "./+types/order-paid";

export const evolve = ({ event }: Event.EvolveArgs) => ({
  status: "paid" as const,
  paidAt: event.timestamp,
});
```

`payload` is optional; an event without one has an empty payload. Its `PayloadArgs` carry
`personal` and `person` besides `z`, for the fields that hold
[personal data](/personal-data/). An event returns the state
fields it sets, merged over the state one level deep: a field returned as `undefined` keeps its
value, so clear one with `null`. `begin` opens the aggregate and gets the event alone, since
there is no state before it; `evolve` folds a later event and gets the state too. An event that can
do both exports both.

Once one of an aggregate's events exports `begin`, the aggregate starts with such an event. A
command that would start it with another event, or put an event that only exports `begin` on an
aggregate that exists, throws `CreationOrderError` and stores nothing: a bug in the handler, which
a reaction does not retry.

When a payload changes shape after events are stored, `<event>.upcast.ts` next to it brings the
old ones up to date as they are read: see [Changing an event's shape](/guides/changing-events/).
The same module lists, in `formerly`, the names a renamed type was stored under, so its old events
are read under the name it has now ([renaming an event type](/guides/renaming-events/#renaming-an-event-type)),
and, in `merged`, the types merged into it, whose events are read as its own
([merging event types](/guides/merging-events/#merging-event-types)).

## State

Without `initialState` in a `state.ts`, the generator infers the aggregate's state from what its events return, each
field typed as the union of what the events assign. With the two events above, a command handler
sees either an order that does not exist yet, every field `undefined`, or one where the fields
`begin` sets are always there: `status: "placed" | "paid"`, `customerId: string` and
`total: number`, with `paidAt?: string`. Any field `begin` sets tells the two apart:

```ts
if (state.status === undefined) return reject("NotPlaced");
state.total; // number
```

`evolve` only runs on an aggregate that exists, so its `state` is the created one. Without any
`begin`, every field is optional, since any event could come first.

Add `state.ts` when you want an initial value before the first event, or when a field's type is
not visible from outside its module:

```ts
// app/domain/order/state.ts
export const initialState = {
  status: "new" as "new" | "placed" | "paid",
  customerId: "",
  total: 0,
};
export const aggregateId = "orderId";
```

`aggregateId` names the payload field that identifies the aggregate. It defaults to
`<aggregate>Id`, so `orderId` for `order`. `state.ts` also says the names the aggregate had, in
`formerly`, or that it is retired: see
[renaming an aggregate or a process](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process).

## What counts as an event

A module at the root of the aggregate is an event when it exports `payload`, `begin` or `evolve`,
and nothing else at run time: those names are an event's alone. One that exports only
`retired = true` is an event type the domain no longer records, whose stored events stay
([retiring an event type](/guides/retiring-events/#retiring-an-event-type)). A module there is a
port when
`infrastructure/` holds a directory named after it. Any other `.ts` file or directory there is
yours: a value object, a domain service, a helper the handlers import, which the generator leaves
alone. `state.ts` and `<event>.upcast.ts` are the only other names it reads.

A mistake that leaves the layout valid, such as an event left with none of `payload`, `begin` and
`evolve` that still imports its `+types`, or a directory named `policy` instead of `policies`, gets
a warning instead of a failure; the full list is in [Conventions](/reference/conventions/checks/#what-the-generator-warns-about).
