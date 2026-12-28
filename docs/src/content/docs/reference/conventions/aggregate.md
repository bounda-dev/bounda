---
title: Aggregate files
description: "The files of an aggregate, one entry each: what they export and what is refused."
---

These files go under `app/domain/<aggregate>/`. An aggregate cannot be named `bounda`, the runtime's
own, which the start refuses too, nor `test`, nor `order-created` next to `order`: their generated
types would meet others.

Where an entry says that the start refuses, the app throws a `ConfigurationError` when it is created.

## State

**`state.ts`**, optional. See [events and state](/guides/events/).

```ts
// app/domain/order/state.ts
export const initialState = { status: "new" as "new" | "placed" | "paid", total: 0 };
export const aggregateId = "orderId";
```

| Export | | What it is |
| --- | --- | --- |
| `initialState` | optional | The state before the first event. Without it, the state is inferred from the events |
| `aggregateId` | optional | The payload field that holds the aggregate's id. Default `<aggregate>Id` |
| `formerly` | optional | The names the aggregate had, oldest first, as a [literal](/reference/conventions/#values-written-as-literals). It needs `aggregateId` ([renaming](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process)) |
| `retired` | alone or with `formerly` | `true` retires the aggregate: its stored events are read as stored, and nothing folds, projects or reacts to them ([retiring](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process)) |

**`bounda generate` and the start refuse**, in the same words:

- a `formerly` that is empty, or that is not an array of strings, which the generator reads as
  literals;
- a `formerly` without `aggregateId`;
- a name in `formerly` that is not an aggregate's key, such as `order` or `orderPayment`; that is
  there twice; that an aggregate has, this one included, current or retired; that another lists; or
  that is `bounda`.

**`bounda generate` refuses**:

- `export *`, which hides `formerly` and `retired`;
- a retired aggregate whose `state.ts` exports anything but `retired` and `formerly`, or whose folder
  holds anything else.

## Event

**`<event>.ts`**, at the root of the aggregate. See [events and state](/guides/events/).

```ts
// app/domain/order/order-placed.ts
import type { Event } from "./+types/order-placed";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ customerId: notPersonal(z.string()), total: z.number().positive() });

export const begin = ({ event }: Event.BeginArgs) => ({
  status: "placed" as const,
  total: event.payload.total,
});
```

| Export | | What it is |
| --- | --- | --- |
| `payload` | optional | The schema of its payload |
| `begin` | one of the two, or both | The state when it opens the aggregate |
| `evolve` | one of the two, or both | The state when it goes on an aggregate that exists |
| `retired` | alone | `true` for a type the domain no longer records: its stored events are read as stored and skipped by every fold ([retiring](/guides/retiring-events/#retiring-an-event-type)) |

An event exports nothing else at run time. That is how the generator tells it from your own modules.

**`bounda generate` refuses**:

- a module that exports `payload`, `begin` or `evolve` and something else besides;
- a module that exports `retired` and anything else.

**Both refuse** an event named `ScheduledCommandFailed`, which the runtime appends to a stream itself.

**The start refuses**:

- a `retired` that is not `true`;
- an event without `begin` or `evolve`, and a `payload` that is not a function;
- a payload whose fields are not [marked](#marks-in-a-payload) as they must be.

### Marks in a payload

The payload of an event or a command, and the state of a process, say which fields hold [personal
data](/personal-data/marking/). Refused when the project compiles, at `<Aggregate>Classification` in
`.bounda/types.ts`, and at the start:

- a field that can hold text and is marked neither `personal`, `person` nor `notPersonal` ([fields
  that hold none](/personal-data/marking/#fields-that-hold-no-personal-data));
- a payload or a state that is not an object, or that keeps keys it does not declare;
- a mark the runtime never reads: under a root that is not a `z.object`, or inside a field.

`rebuildReadModel` refuses them as the start does. The start judges text by the schema alone, so it lets
through a field whose `.transform()` is what makes it text.

Refused at the start alone:

- two fields marked `person`;
- a field given two of `personal`, `person` and `notPersonal`;
- a process `state` that starts with a `personal` or `person` field set.

## Event upcast

**`<event>.upcast.ts`**, next to its event. See [changing an event's
shape](/guides/changing-events/).

| Export | | What it is |
| --- | --- | --- |
| `upcasts` | any of the three | A tuple of upcasters, oldest version first, declared with `satisfies Event.Upcasts` or `as const` and no annotation. Each takes the payload and, optionally, [the event's context](/guides/changing-events/#what-an-upcaster-knows-about-the-event) ([what the types check](/guides/changing-events/#what-the-types-check)) |
| `formerly` | any of the three | The names the type itself was stored under before, oldest first ([renaming](/guides/renaming-events/#renaming-an-event-type)) |
| `merged` | any of the three | Every name the types merged into it were stored under, in any order ([merging](/guides/merging-events/#merging-event-types)) |

`formerly` and `merged` are [literals](/reference/conventions/#values-written-as-literals). Next to a
retired event, they are all it may export.

**`bounda generate` and the start refuse**:

- one that exports none of the three;
- `upcasts` next to a retired event;
- a `formerly` or a `merged` that is empty, or that is not an array of strings;
- a name in either that is not an event type's name; that is there twice; that is an event or a
  retired event of the aggregate; that the other of the two lists; that another event of the
  aggregate lists in either; or that is `ScheduledCommandFailed`;
- one with no event next to it.

**`bounda generate` refuses** `export *`.

**The start refuses** an `upcasts` that is not a non-empty array of functions, and an [upcaster that
throws on a forgotten field](/reference/conventions/checks/#an-upcaster-that-cannot-read-null).

## Command

**`commands/<command>.ts`**. See [commands and rejections](/guides/commands/).

```ts
// app/domain/order/commands/pay-order.ts
import type { Command } from "./+types/pay-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.uuid()) });

export const rejections = ({ command }: Command.RejectionsArgs) => ({
  AlreadyPaid: `Order ${command.aggregateId} was already paid`,
});

export const handler = ({ state, events, reject }: Command.HandlerArgs) =>
  state.status === "paid" ? reject("AlreadyPaid") : [events.orderPaid()];
```

| Export | | What it is |
| --- | --- | --- |
| `payload` | optional | The schema of its payload, [marked](#marks-in-a-payload) as an event's |
| `rejections` | optional | A message for each code the handler may reject with |
| `handler` | required | Decides: the events to store, or a rejection |

**`bounda generate` refuses** a command that is a directory, and two commands with the same key
anywhere in the app, since `app.commands` is one namespace.

**The start refuses** an export that is not a function.

## Command upcast

**`commands/<command>.upcast.ts`**, next to its command. See [scheduled
commands](/guides/stored-state/#scheduled-commands).

| Export | | What it is |
| --- | --- | --- |
| `upcasts` | either, or both | A tuple of upcasters, oldest version first, declared with `satisfies Command.Upcasts` or `as const` and no annotation. Each takes the stored payload and, optionally, a `CommandUpcastContext`. The last returns the payload as the command's caller gives it |
| `formerly` | either, or both | The names the command was stored under before, oldest first, as a [literal](/reference/conventions/#values-written-as-literals) |

**`bounda generate` and the start refuse**:

- one that exports neither;
- one that exports `merged` or `retired`, which commands do not have;
- a `formerly` that is empty, or that is not an array of strings;
- a name in `formerly` that is not a command type's name, that is there twice, that is a command of
  the app, or that another command's `formerly` lists.

**`bounda generate` refuses** one with no command next to it, and `export *`.

**The start refuses** an `upcasts` that is not a non-empty array of functions.

## Port

**`<port>.ts`**, at the root of the aggregate. It is a port because `infrastructure/<port>/` exists.
See [ports](/guides/ports/).

```ts
// app/domain/order/inventory.ts
export interface Inventory {
  available(args: { readonly skus: readonly string[] }): Promise<boolean>;
}
```

| Export | | What it is |
| --- | --- | --- |
| `interface <Port>` | required | What it does, named after the file. A type alias does too |
| `sendsPersonalData` | when it sends personal data out | The categories it sends, `satisfies Port.SendsPersonalData` |
| The [six handlers](#the-six-handlers) | with `sendsPersonalData` | What tells whoever received the data |
| `returnsPersonalData` | when its calls answer what can hold text | Whose personal data each call returns, or `false`, `satisfies Port.ReturnsPersonalData` ([personal data a port returns](/guides/calling-the-outside-world/#personal-data-a-port-returns)) |

**`bounda generate` refuses**:

- a module that does not export the interface;
- a port without an implementation, or with directories among them;
- a port named after an event of its aggregate;
- a port named after what the handlers receive: `command`, `state`, `events`, `event`, `commands`,
  `idempotencyKey`, `signal`, `aggregateId`, `after`, `reject` or `forget`;
- one of the six handlers without `sendsPersonalData`;
- `recipient`, which its implementations export.

**The compiler refuses**, at `<Owner>PortReturns` and `<Owner>Recipients` in `.bounda/types.ts`:

- a port that answers what can hold text and exports no `returnsPersonalData`, or one that does not
  fit the port;
- `sendsPersonalData` without one of the six handlers, naming the port and the event it tells;
- a method that answers something other than a promise, in a port that sends personal data, those it
  groups in an object included;
- a promise, a class or a built-in object, such as a `Map`, in such a port: it holds methods and plain
  data, since no call to anything else is recorded;
- a category the app does not declare, where the port writes it.

**The start refuses** a port without an implementation, and:

- a `sendsPersonalData` that lists no category, names one twice, or names one the app does not have or
  retired;
- one that lacks one of the six handlers;
- a key in `sendsPersonalData.formerly` that is not `"<aggregate or read model>.<port>"`, that is a
  port of the app, or that two ports name;
- a `returnsPersonalData` that is neither `false` nor an object, or that declares a call without a
  `persons` function, with a `personsOnError` that is no function, or with a category the app does not
  have or retired.

### The six handlers

A port that sends personal data exports all of them (see [recipients](/personal-data/recipients/)):

| Handler | What it tells |
| --- | --- |
| `onPersonalDataForgotten` | The person was forgotten |
| `onPersonalDataRedacted` | Something of theirs was corrected |
| `onProcessingRestricted` | Their data may not be used |
| `onProcessingRestrictionLiftAnnounced` | The restriction will be lifted |
| `onProcessingRestrictionLifted` | It was |
| `onTenantForgotten` | The whole tenant was forgotten |

## Implementation

**`infrastructure/<port>/<implementation>.ts`**. The [configuration](/reference/configuration/#ports)
picks one by its file name. See [ports](/guides/ports/).

```ts
// app/domain/order/infrastructure/inventory/fake.ts
import type { Inventory } from "../../inventory.ts";

export default { available: async () => true } satisfies Inventory;
```

| Export | | What it is |
| --- | --- | --- |
| `default` | one of the two | The implementation, `satisfies <Port>` |
| `create` | one of the two | Builds it when the app is created, typed as `CreateImplementation<Port>` |
| `recipient` | when its port sends personal data | Who receives it, `satisfies Port.Recipient` from the port's `+types`, or `null` when nothing leaves the app through it |

Every implementation of such a port exports `recipient`, whether the configuration picks it or not.
Its `kind` and its `safeguard` take their value alone or, under two laws or more, [one per
law](/personal-data/recipients/#under-several-laws).

**`bounda generate` refuses**:

- an implementation with no port;
- one that exports no `recipient` for a port that sends personal data, or exports one for a port that
  sends none.

**The start refuses** the same, one that exports both `default` and `create` or neither, and:

- a `recipient` without a name, a kind the GDPR names or an ISO 3166-1 country;
- a `recipient` without the [safeguard its
  country takes](/personal-data/recipients/#a-transfer-by-its-country), or with one where it takes
  none. These two do not compile either;
- a `recipient.formerly` that lists anything but file names, one that is an implementation of the
  port, or one that two of them name.
