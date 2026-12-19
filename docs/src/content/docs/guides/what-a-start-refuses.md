---
title: What a start refuses
description: "The stored events a start cannot account for: what each message means and what to do about it."
---

A start refuses a store that holds events its code cannot account for. It usually follows a module
that was deleted or renamed without saying so, or code older than the store. Come here with the
message: find its words in a table, and the row says why and what to do.

An app refuses to start, and so do a [rebuild](/guides/rebuilding/),
[`bounda forget-ledger prune`](/reference/cli/forget-ledger/#bounda-forget-ledger-prune) and
[`bounda forget-ledger stranded`](/reference/cli/forget-ledger/#bounda-forget-ledger-stranded). Each
throws a `ConfigurationError` that lists every problem of one kind, one a line. Once you solve one
list, the next start may show another.

| The message begins | What it lists |
| --- | --- |
| `The store holds events this code does not account for:` | [Events no module reads](#events-no-module-reads) and [names the store already holds](#names-the-store-already-holds) |
| `The store holds names of commands this code does not account for:` | Names of commands given otherwise, refused as [those of events](#names-the-store-already-holds) are. A command that is gone refuses nothing ([scheduled commands](/guides/stored-state/#scheduled-commands)) |
| `The store holds events of retired types this code cannot seal:` | [Retired types it cannot seal](#retired-types-it-cannot-seal) |

What is refused in a module itself, whatever the store holds, is in [each file's
entry](/reference/conventions/aggregate/#event-upcast).

## Events no module reads

```
The store holds events this code does not account for:
- order.OrderNoted: no module of the aggregate "order" names it. Retire it: add order-noted.ts to the aggregate, exporting only `export const retired = true`; or, if it was renamed, add "OrderNoted" to `formerly` in the <event>.upcast.ts of the event it became, or to `merged` in that of the event it was merged into
```

| The message says | Why | What to do |
| --- | --- | --- |
| `no module of the aggregate "order" names it` | Its module was deleted, or it was renamed or merged without its old name in `formerly` or `merged`. Or a newer deploy added the event and this code is older | If newer code added it, deploy that code: roll forward, never back. Otherwise [retire it](/guides/retiring-events/), or list the name: [renaming](/guides/renaming-events/#what-goes-in-formerly), [merging](/guides/merging-events/#what-goes-in-merged) |
| `past the 1 OrderPlaced, the event it is now, reads` | The upcasters of its old name were left behind | Carry them into the upcast module of the event it is now ([renaming](/guides/renaming-events/#its-upcasters-move-with-it)). For a merged name, make them tell the payloads apart by the context's `type` ([merging](/guides/merging-events/#merging-event-types)) |
| `past the 2 this code reads: newer code wrote it` | This code is older than the store | Deploy the newer code: roll forward, never back ([what the runtime checks](/guides/changing-events/#what-the-runtime-checks)) |
| `is retired, but it opened streams of "order"` | Its events opened streams of an aggregate whose state `begin` sets up | [Keep a module that reads it](#a-retired-type-that-opened-streams) |
| `no event of this Bounda's runtime` | A newer Bounda wrote it | Upgrade `@bounda-dev/core` to it |
| `the store holds streams of the aggregate "invoice"`, or `instances of the process` | No aggregate or process of the code names them | [Retire it, or list its name](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process). If newer code added it, deploy that code: roll forward, never back |

### A retired type that opened streams

```
- order.OrderOpened is retired, but it opened streams of "order", whose state begin sets up: a fold skips a retired event, so their state would lack what it began with. Keep a module that reads it, as its own does, instead of retiring it
```

**`begin` sets up the aggregate's state** when either holds:

- an event of the aggregate exports `begin` now;
- a start recorded that the retired type's module exported it. So retiring the one type whose
  `begin` opened the state is refused too.

A start [records it](#when-a-start-records) with the type's marks, so start once with the module on
a tenant open to writes, or let a frozen one's pass run, before retiring.

**An event opened its stream** when it was the first one there that the runtime did not write. A
`ScheduledCommandFailed` at the head of the stream does not count.

**During a rolling deploy**, an instance of the earlier code may open a stream with the type after
the instance that retires it started. A command on that stream then fails with the same
`ConfigurationError`, whether it folds the stream from its first event or from a
[snapshot](/concepts/long-streams/#snapshots). No other event opens the stream again.

## Names the store already holds

The store records every name of each event. A name it recorded never names another event, even one
no event was ever written under. The list starts with every name this code gives otherwise:

```
- order.OrderCreated, order.OrderPlaced: the store holds "OrderCreated" and "OrderPlaced" as names of one event, so two events cannot take them: keep each in formerly or merged of one event, and give a new event a name the store never held; if this code is older than a rename or a merge of them, deploy the newer code: roll forward, never back
- order.OrderCreated: it takes "OrderCreated", which the store holds as a name of the event "OrderPlaced", which this code does not declare: if OrderCreated is that event renamed back, list "OrderPlaced" in its formerly; if it is a new event, give it a name the store never held; if this code is older than the rename, deploy the newer code: roll forward, never back
- order.OrderContactSet: the store holds "OrderAddressSet" and "OrderPhoneSet" as names of different events: list in merged the names of an event it takes in, and in formerly only those it had itself
- order.OrderCancelled: merged takes in "OrderRejected", which the store holds as a name of the event "OrderDeclined": list "OrderDeclined" in merged too, since a merge takes in a whole event
- order.OrderNoted: "OrderNoted" was retired, so no event takes its name again: give the event another, with "OrderNoted" in its formerly if it reads the events retired under it
- order.OrderPaid: the store holds "OrderSettled" as merged into "OrderPaid", so it stays in merged: list it there, never in formerly nor as an event's name
- order.OrderPaid: the store holds "OrderPaidOut" as a name of this event itself, not of one merged into it: list it in formerly, not in merged
```

| The message says | Why | What to do |
| --- | --- | --- |
| `as names of one event, so two events cannot take them` | A name was taken out of `formerly` or `merged` and given to a new event. Or the code is from before a rename or a merge, and declares as two events what the store holds as one | Keep both names in one event, and give the new event a name the store never held. If the code is the older one, deploy the newer |
| `which this code does not declare` | An event takes a name of another without declaring that one's current or retired name. See [below](#a-name-of-an-event-left-out) | It depends on which of three it is |
| `as names of different events` | `formerly` lists the names of another event | List in [`merged`](/guides/merging-events/#what-goes-in-merged) the names of a type taken in |
| `since a merge takes in a whole event` | `merged` lists a former name of another event without its current or retired one | List that one too |
| `was retired, so no event takes its name again` | An event is named as a type the store recorded retired, and would read the retired events as its own | [Take it back](/guides/retiring-events/#taking-a-retired-type-back) under another name |
| `so it stays in merged` | A merged name was moved to `formerly`, or made an event again | List it in `merged` |
| `as a name of this event itself` | A name of the event's own was moved to `merged` | List it in `formerly` |

### A name of an event left out

The start cannot tell these three apart, so the message names them all:

| What it is | What to do |
| --- | --- |
| An event [renamed back](/guides/renaming-events/#what-goes-in-formerly), without the name it leaves | List that name in `formerly` |
| A new event under a name a rename left | Give it a name the store never held |
| Code from before the rename | Deploy the newer code |

## Retired types it cannot seal

What a retired type holds in the clear is sealed by the marks the store recorded while it had its
module. When the store holds events of a retired type, the start checks those marks:

```
The store holds events of retired types this code cannot seal:
- order.OrderNoted is retired, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its module on the frozen tenant run that pass, or deploy once with its module on a tenant that is not frozen, then retire it
- order.OrderNoted is retired, and its recorded marks seal values in the category "notes", which bounda.personal-data.ts neither declares nor retires: declare it again, its whole declaration with retired: true
- order.OrderNoted is retired, but its recorded marks give "note" different categories (default, notes), some of its events may hold it in the clear, and no backfill walk has sealed every value of it under one of them: deploy once with its module declaring note, optional and marked in the category to keep, let the backfill catch up, then retire it
```

| The message says | Why | What to do |
| --- | --- | --- |
| `no start has recorded what it marks personal yet` | No start of this Bounda ran with the type's module. Or only starts on a [frozen tenant](/personal-data/freezing-a-tenant/) did, and their instances have not run a pass since it thawed | Let one run that pass, or put the module back for one deploy. Then retire it |
| `which bounda.personal-data.ts neither declares nor retires` | The category was deleted, so nothing would say how long to keep the values | Declare it again, with `retired: true`: a category is [retired](/personal-data/changing-the-declaration/#retiring-a-category), not deleted |
| `give "note" different categories` | Deploys marked the field differently, and one may have left values in the clear | [Settle the field](#marks-that-disagree) |

**When a start already recorded the type retired**, its module cannot come back under its name. The
deploy that puts it back [takes it back](/guides/retiring-events/#taking-a-retired-type-back) under
another name instead, and the next one retires it under that name. The message says so.

### Marks that disagree

To settle the field:

1. Deploy once with the module declaring it, optional and marked in the category to keep.
2. Wait for `personalDataBackfill.caughtUp` in `app.getLag()`.
3. Retire the type.

A value left in the clear would otherwise be sealed under whichever category the store recorded, not
under the one the last code meant. A deploy may have left some when its schema held the field
without marking it, or when it marked nothing of the type.

The field needs nothing in either of these cases:

- **Every deploy marked it or did not hold it.** Each value was sealed as it was appended.
- **A backfill settled it.** The set of marks under which a walk last sealed the whole store, with
  no instance on other marks running, marks the field.

Every set of marks records the top-level fields of the schemas it was seen with. One an older Bounda
recorded says nothing of them, so it counts as holding the field.

### Retired aggregates and processes

The types of a [retired aggregate](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process),
and the state of a retired process, are checked the same way. Each message says what to deploy once:

```
- invoice.InvoiceSent is retired with its aggregate, but no start has recorded what it marks personal yet: a start records the marks of every type it has a module for, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with the aggregate's modules on the frozen tenant run that pass, or deploy once with the aggregate's modules on a tenant that is not frozen, then retire the aggregate
- the process "order.refund" is retired, but no start has recorded what its state marks personal yet: a start records what the state of every process it runs marks, and one on a frozen tenant only after the thaw, on its instance's first pass since. Let an instance that started with its modules on the frozen tenant run that pass, or deploy once with its modules on a tenant that is not frozen, then retire it
```

Once a start recorded it retired, its modules come back under another name, with the old one in the
`formerly` of the aggregate's `state.ts` or the process's `index.ts`.

## During a rolling deploy

| The deploy | The previous code's restart |
| --- | --- |
| Renames, retires or merges a type | Refused as soon as an instance of the new code has started, even if that one wrote nothing: the start records the change. Roll forward |
| Reorders a `formerly`, or renames an event back | Not refused |
| Adds an event | Not refused, until the store holds an event of the new type |

## While the app runs

The backfill, an export and a redaction check a retired type again when they run, against the marks
the store holds then. Other code may have recorded more since the start. On such a problem:

- the backfill holds its walk and logs it;
- an export or a redaction is refused with the same message, as the next start is.

## How it works

The store keeps each name with the identity of the event it names, and its role there: current,
former, merged or retired. With each type's marks it keeps whether its module exports `begin`.

### When a start records

| Tenant | When it records the names, the marks and `begin` |
| --- | --- |
| Open to writes | At the start. The names go last, once every check passed |
| Frozen | After the thaw, on its instance's first pass since |
| Forgotten | Never |

A start records only the names that changed. It reads the store again as it does. If another start
recorded something since that refuses this code, it records none of its names and logs a warning.
