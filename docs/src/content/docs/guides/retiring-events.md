---
title: Retiring events
description: Stop recording an event type, with the events it left still readable and their personal data within reach.
---

Retire an event type when the domain no longer records it. Its events stay in the store: they are
facts, and the streams that hold them are read for as long as the store lasts. Deleting the module
instead leaves events that no module names, and [the start refuses the
store](/guides/what-a-start-refuses/#events-no-module-reads).

## Retiring an event type

The module keeps its file name and exports nothing but `retired`:

```ts
// app/domain/order/order-noted.ts
export const retired = true;
```

Run `bounda generate` after the change, as for any module. Do it [one deploy after the last one that
had the module](#before-you-retire-it).

From then on:

| | What happens |
| --- | --- |
| New events | None. A retired type has no builder, no `+types` and no member in the aggregate's events, so no command can append it |
| The aggregate's state | A fold skips the type: `begin` and `evolve` never see it, and the state lacks what it changed. The aggregate's [snapshots](/concepts/long-streams/#snapshots) are retired, as for any change to how its state is folded |
| Its stored events | They are read as stored, in whatever schema version wrote them |
| Its upcasters | They go with it. `bounda generate` and the start refuse `upcasts` next to a retired event, whose upcast module keeps only [its former names](#retiring-a-renamed-type) |
| Policies, projections and processes | [Nothing reacts to it](#what-reacted-to-it) |
| A [rebuild](/guides/rebuilding/) | It replays the stream without it |
| Its personal data | It [stays reachable](#its-personal-data) |

## Before you retire it

Nothing marks the fields of a retired type any more. The values it holds in the clear are sealed by
the marks the store recorded while the type had its module, so a start must have recorded them
first:

1. Deploy the code that still has the module, and start it once on every tenant that holds the type.
2. If the marks of the type changed since its events were written, let the backfill catch up:
   `personalDataBackfill.caughtUp` in `app.getLag()` is `true`.
3. Retire the type in the next deploy.

A start on a [frozen tenant](/personal-data/freezing-a-tenant/) records them once the tenant is
thawed. A retired type with no marks recorded [is
refused](/guides/what-a-start-refuses/#retired-types-it-cannot-seal).

**A type whose events opened streams** cannot always be retired: where `begin` sets up the
aggregate's state, the type that opened the stream [keeps its
module](/guides/what-a-start-refuses/#a-retired-type-that-opened-streams).

## What reacted to it

`bounda generate` and the start refuse what still names the type or one of its former names:

- a process handler named after it;
- a policy or a projection named after it that exports no `on`;
- an `on` that names it.

The start alone refuses a process's `config` or `correlate` that names it
([conventions](/reference/conventions/reactions/#what-is-refused)).

What was under way when it was retired:

- **A delayed policy's run.** If the policy no longer handles the event's type, retired or not, the
  run is dropped and settled. The worker logs
  `delayed policy run dropped: the policy no longer handles its event`.
- **A process that failed on it.** It can still be retried or discarded: its [dead
  letter](/guides/dead-letters/#a-failed-process) names the instance.

## Its personal data

| What the events hold | What happens to it |
| --- | --- |
| Sealed | It stays sealed under the person and category its envelope names. `forget`, the [export](/personal-data/exporting/) and [`redact`](/personal-data/correcting/) reach it by that envelope |
| In the clear, written before its fields were marked | The [backfill](/personal-data/marking-later/) seals it as the type was marked when it had its module |

Every start records, for each type it has a module for, what it marks personal, its person field and
the category of each field. The store keeps them in `bounda_event_marks`, once per set of marks.

## Retiring a renamed type

A type that was renamed, or took others in, keeps their names when it is retired. Its module exports
only `retired`, and its upcast module only `formerly` and `merged`:

```ts
// app/domain/order/order-placed.ts
export const retired = true;
```

```ts
// app/domain/order/order-placed.upcast.ts
export const formerly = ["OrderCreated"];
```

- Its events, under any of its names, are read as stored. The marks a start recorded under any of
  them seal them.
- Without the upcast module, the events stored as `OrderCreated` are of a type no module names, and
  the start refuses the store.

**A type merged from two that gave one field different categories**, such as an address's `value`
and a phone's, retires as soon as no deploy may have left that field in the clear ([marks that
disagree](/guides/what-a-start-refuses/#marks-that-disagree)). Each value keeps the category it was
sealed in.

## Taking a retired type back

Take it back under another name, which is a [rename](/guides/renaming-events/):

1. Delete its retired module.
2. List its name in the `formerly` of the event that takes it.
3. If it has an upcast module, move its names too, and delete that module. Those in its `formerly`
   go into that event's `formerly`, oldest first and ahead of its name. Those in its `merged` go
   into that event's `merged`.
4. Make the event's upcasters reach the versions its events were stored in. They keep them, and the
   start refuses one written past the version this code reads.

**Its own name comes back only in a second deploy**, by renaming back the event that took it. Once a
start recorded the name retired, a start refuses an event named so, which would read the retired
events as its own. It refuses the code from before the retirement for the same reason: roll forward.

What happens to its events:

- Every fold applies them again, so the aggregate's snapshots are folded again.
- A [projection](/guides/read-models/) sees them only after a [rebuild](/guides/rebuilding/), as a
  new projection would.
- The marks of today seal them. The backfill walks once more when that changes the marks it seals
  them by, or the shape it writes them in.
