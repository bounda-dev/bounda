---
title: Renaming events
description: Give an event type a better name, with the events stored under the old one still readable.
---

Rename an event type when its name no longer says what happened. A stored event keeps the name it
was recorded under, whatever the code calls it today. So the rename is declared next to the event,
and the old events are read through that declaration.

[Merging event types](/guides/merging-events/) and [retiring one](/guides/retiring-events/) are
declared in the same place.

## Renaming an event type

To rename `OrderCreated` to `OrderPlaced`:

1. Rename its module, `order-created.ts` to `order-placed.ts`.
2. List the name it had in `formerly`, in the event's upcast module:

   ```ts
   // app/domain/order/order-placed.upcast.ts
   export const formerly = ["OrderCreated"];
   ```

3. Use the new name [where the code names the event](#what-reacts-to-the-event).
4. Run `bounda generate`, as for any change to a module.

From then on, an event stored as `OrderCreated` is read as an `OrderPlaced`. `evolve`, projections,
policies, processes, a rebuild and an export see the current name, and every new event is written
under it. The store is not rewritten.

`formerly` stands alone when only the name changed. It sits next to `upcasts` when the payload
[changed too](/guides/changing-events/).

## What goes in `formerly`

| Case | What to list |
| --- | --- |
| The type was renamed twice | Both names, oldest first: `["OrderCreated", "OrderSubmitted"]` |
| The type goes back to a name it had | The name it leaves. An `OrderPlaced` that is `OrderCreated` again exports `formerly = ["OrderPlaced"]` |
| Another type was merged into it | Not here: that type's names go in [`merged`](/guides/merging-events/#what-goes-in-merged) |

- **A name is current or former, never both.** Renamed back without the name it leaves, the event
  [is refused at the start](/guides/what-a-start-refuses/#names-the-store-already-holds), which
  cannot tell it from a new event that takes an old name.
- **A former name is no other type.** A new event that takes it back is refused. The [full
  list](/reference/conventions/aggregate/#event-upcast) of what is refused is the same for
  `bounda generate` and the start, in the same words.
- **It is a literal.** `bounda generate` reads `formerly` without running the module, so write an
  array of strings, `as const` or not. The start refuses a module whose `formerly` or `merged` [is
  no longer what the generator read](/reference/conventions/checks/#a-literal-that-changed).
- **A name the store never held is no error.** A type can be renamed before any event of it is
  written.

### Taking a name out

A name stays in `formerly` as long as its events do:

| The store | What happens when the name is taken out |
| --- | --- |
| Holds events under it | It is a type no module names, and [the start refuses the store](/guides/what-a-start-refuses/#events-no-module-reads) |
| Holds none | The name stays the event's in the store. No other event takes it, as its name or in its `formerly` |

## Its upcasters move with it

The schema version belongs to the event, not to its name, so it counts on across a rename. An
`OrderCreated` stored in version 2 goes through the upcasters from version 2 on, as an `OrderPlaced`
of version 2 does.

- Move the old type's upcasters into the new upcast module as they are.
- The next change of shape is one more at the end.

If they are left behind, the start refuses the store. The message begins so, and says where to carry
them:

```
order.OrderCreated was written in schema version 3, past the 1 OrderPlaced, the event it is now, reads
```

## What reacts to the event

A policy, a projection or a process handler whose file is named after the old name,
`notify-on-order-created.ts`, reacts to the event it became. It keeps its own name, so a policy
keeps its place in the stream. Its `+types` give it the current event.

| Where the event is named | After the rename |
| --- | --- |
| The file name of a policy, a projection or a process handler | Leave it |
| The commands that record it | `events.orderPlaced(…)` |
| An `on` | The new name. `bounda generate` and the start refuse the former one, and say the current one |
| A process's `config` and `correlate` | The new name. The start refuses the former one, and says the current one |
| A check of `event.type` | The new name |
| A redaction target written in code | The new name |

A file named after the old name and one named after the new, both reacting the same way, are
[refused as one reaction twice](/reference/conventions/reactions/#what-is-refused). Keep one.

### Renaming the reaction's own file

| File | What happens |
| --- | --- |
| A policy | It becomes another policy, under [another key](/concepts/ids-causation-and-correlation/#what-stays-outside). The old name's delayed runs and letters to retry are left behind. During a rolling deploy both names react |
| A projection or a process handler | Nothing they keep changes. The key is the read model or the process, not the file |

## Where the old name still shows

Only the global stream shows what is stored: [reading the stream](/guides/reading-the-stream/) hands
out an event under the name and version it was stored with. Everything else uses the current name:

- dead letters and last failures;
- a person's and a tenant's export;
- the `eventTypes` of a remembered answer;
- what `catchUpReadModels({ through })` waits for.

## During a rolling deploy

Roll forward, never back ([deploying a change to
events](/guides/releasing/#deploying-a-change-to-events)).

| While both versions run | What happens |
| --- | --- |
| The new code reads an event the earlier code still writes under the old name | It reads it, in any version its upcasters cover |
| The earlier code meets an event written under the new name | It cannot tell it was renamed. It answers [`SCHEMA_AHEAD`](/guides/changing-events/#what-the-runtime-checks), as for any type newer code wrote |
| An instance of the earlier code restarts | It is refused once an instance of the new code has started, even if that one wrote nothing |
| The same, when the deploy renames an event back | It starts: it declares the same names, another of them current |

The restart is refused because the new code's start records the rename. The earlier code takes the
old name without the new one, as a new event under the old name would.

A backup taken before the rename restores as it is: its events are read by their names.

## How it works

- **The names share one identity.** The store records every name of the event with it. It is the
  first name of `formerly` at the first start that records them, or the event's own name without
  one. Every later start keeps it.
- **The marks go by that identity.** It names the event's [marks of personal
  data](/personal-data/marking-later/#renamed-event-types) for as long as the event lives.
- **So a rename erases and reseals nothing.** The answers remembered for [idempotent
  commands](/guides/idempotent-commands/) stay, and the [backfill](/personal-data/marking-later/)
  does not walk the store again. That holds for the first rename and a later one, for a reordered
  list, and for an event renamed back to a name it had.
- **Snapshots are folded again, once.** `formerly` is part of what folds the aggregate's state, so
  adding it retires the aggregate's [snapshots](/concepts/long-streams/#snapshots), as an upcaster
  does.
