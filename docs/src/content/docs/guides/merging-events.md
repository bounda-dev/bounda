---
title: Merging events
description: Make one event type of two that record the same thing, with the events of both still readable.
---

Merge event types when their events now record one thing. The event they become lists in `merged`
the types it takes in, and the events stored under each are read as its own. A merge [is for
good](#a-merge-is-for-good), so read this page before the first deploy of one.

When one type only changed its name, [rename it](/guides/renaming-events/) instead.

## Merging event types

`OrderAddressSet` and `OrderPhoneSet`, both `{ value }`, become `OrderContactSet`. Their modules go,
and the new event's upcast module names them:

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

Then run `bounda generate`.

- **The payload holds what either said**, here `{ address?, phone? }`. The event's `payload` admits
  each part alone, and its `evolve` reads either.
- **The upcaster tells them apart by `type`**, the name each event was stored under ([what an
  upcaster knows](/guides/changing-events/#what-an-upcaster-knows-about-the-event)). Payloads that
  look alike, as these two do, would be read the same without it.
- **Each event enters the chain at the version it was stored with**, whichever name it has. Two
  types whose versions differ enter at different links, so the upcasters must carry each from where
  it was stored.

## Into a type that stays

Delete the module of the type taken in, and list it in the upcast module of the one that stays. That
one keeps its name and its identity. Here `OrderRejected`, a `{ reason }`, goes into
`OrderCancelled`, a `{ reason }` too:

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

Add an upcaster unless the two types mean the same. An event stored in the version its event has now
goes through no upcaster, so it is the version this one adds that makes it run. Without it, every
`OrderRejected` would read as a cancellation like any other, and nothing would say so:
`bounda generate` and the start cannot tell two payloads that look alike from two that mean the
same.

## What goes in `merged`

- **Every name** the types it takes in were stored under, in any order. One that was renamed before
  brings its own former names.
- **Literals**, under [the rules of `formerly`](/reference/conventions/aggregate/#event-upcast).
  `bounda generate` and the start refuse the same, in the same words: a name that both `formerly`
  and `merged` list, or that two events list between them, for example.
- **For as long as their events last.** A name taken out while the store holds events under it is a
  type no module names, and [the start refuses the
  store](/guides/what-a-start-refuses/#events-no-module-reads). With no event under it, the name
  stays the event's in the store, and no other event takes it.

A merged name is read as a former one is: as the current name, [in every
reader](/guides/renaming-events/#where-the-old-name-still-shows), a redaction target and a dead
letter included.

## Keeping the answers remembered before

The answers remembered for [idempotent commands](/guides/idempotent-commands/) are sealed under the
[marks of personal data](/personal-data/marking-later/#renamed-event-types) of their day. A merge
that changes those marks erases them, once, as any change of marks does:

| The merge | Answers remembered before it |
| --- | --- |
| `merged` alone, so a new type, and either type marked personal data | Erased: the marks are named after the new type |
| Into a type renamed or that stays, and a type merged in marked personal data | Erased, even when the marks are the same: they now name one event where they named two |
| Into a type renamed or that stays, with no mark changed | Kept |

So to keep them, make the new event the one type renamed, which took the other in:

```ts
// app/domain/order/order-contact-set.upcast.ts
export const formerly = ["OrderAddressSet"];
export const merged = ["OrderPhoneSet"];
// and the same upcasts
```

Here the answers stay if `OrderPhoneSet` marked nothing personal and `OrderContactSet` marks what
`OrderAddressSet` did.

## Review what reacts to it

Merging into a type means that its reactions receive the events of every type merged in: those still
to handle, and those a rebuild replays. Read each one again.

| A reaction that names | What happens |
| --- | --- |
| The event's current name, or one in its `formerly` | It receives the events of every merged type too |
| A merged name, in the file name of a policy or a projection without `on`, or of a process handler | Refused by `bounda generate` and the start |
| A merged name, in an `on` | Refused by both |
| A merged name, in a process's `config` or `correlate` | Refused by the start |

A merged name is refused because that reaction took one type alone. Reacting to the type it was
merged into, it would take every event of it.

**When there is a reaction to the current type**, fold the refused one into it. Side by side, both
would react to every event.

**When there is none**, keep the reaction and make it tell the events apart by their payload. An
upcaster shapes the payload by the type each was stored under; `event.type` is the current one for
all. Then name the current type:

| Reaction | Where to name it | What it keeps |
| --- | --- | --- |
| A policy | In its `on` | Its file's name, and with it its place in the stream and its letters |
| A projection | In its `on` | Its file's name |
| A process handler | In its file's name, and in the process's `config` and `correlate` | The process stays as it was |

## A merge is for good

The first start that runs the merge records it: every name the type taken in was stored under is now
merged into the event, those no module lists any more too. From then on [a start
refuses](/guides/what-a-start-refuses/#names-the-store-already-holds):

- a merged name back as a type of its own;
- a merged name listed in `formerly`;
- a name of the event's own moved to `merged`.

A merge also takes in a whole event. Listing in `merged` a former name of another event, without its
current or retired name, is refused too. The message says to list that one as well.

Code from before the merge is refused at its restart from then on, as [after a
rename](/guides/renaming-events/#during-a-rolling-deploy): roll forward.

## How it works

- **Snapshots are folded again, once**: `merged` retires the aggregate's
  [snapshots](/concepts/long-streams/#snapshots), as `formerly` does.
- **The marks go by the event's identity**, the one the store recorded for its own names, never by a
  merged name. Those a start recorded for each merged type are the event's own too.
- **The backfill walks once more** when the event marks personal data
  ([backfill](/personal-data/marking-later/)).
- **Until code from before the merge stops**, neither the backfill nor a redaction writes an event
  in its current shape. That code reads each merged type in its own versions.
