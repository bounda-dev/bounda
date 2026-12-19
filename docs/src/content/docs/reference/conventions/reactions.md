---
title: Policies and processes
description: "The files that react to events, one entry each: what they export and what is refused."
---

These files go under `app/domain/<aggregate>/`. Where an entry says that the start refuses, the app
throws a `ConfigurationError` when it is created.

## Policy

**`policies/<action>-on-<event>.ts`**. See [policies](/guides/policies/).

```ts
// app/domain/order/policies/issue-invoice-on-order-paid.ts
import type { Policy } from "./+types/issue-invoice-on-order-paid";

export const handler = async ({ event, commands }: Policy.HandlerArgs) => {
  await commands.issueInvoice({ orderId: event.aggregateId, method: event.payload.method });
};
```

| Export | | What it is |
| --- | --- | --- |
| `handler` | required | What it does |
| `on` | optional | The event types it reacts to, as they are named now, in place of the one its name ends with. A string or an array, as a [literal](/reference/conventions/#values-written-as-literals) |
| `delay` | optional | How long after the event it runs ([delaying a policy](/guides/deadlines-and-delays/#delaying-a-policy)) |
| `restricted` | optional | The [basis it processes restricted data on](/personal-data/restricting/#processing-restricted-data-anyway) |

### Whose events

| Folder | Whose events |
| --- | --- |
| `policies/` | The aggregate's own |
| `policies/<other-aggregate>/` | That aggregate's |
| `policies/bounda/` | The runtime's: `PersonalDataForgotten`, `PersonalDataRedacted`, `ProcessingRestricted`, `ProcessingRestrictionLiftAnnounced`, `ProcessingRestrictionLifted` |

### What is refused

**By `bounda generate` and at the start**:

- an event its source does not have, or that it retired;
- an `on` that names no event, one event twice, or a name an event had before. The message says the
  name it has now;
- an `on` that names an event merged into another, and a file named after one that exports no `on`;
- two policies of one aggregate and one source that export no `on`, differ only in the event their
  names end with, and are named after two names of one event: `notify-on-order-created.ts` next to
  `notify-on-order-placed.ts`, once `OrderCreated` is in the `formerly` of `OrderPlaced`. Each event
  would be handled twice. An `on` does that on purpose;
- a key that [another policy or process takes](#keys).

**By `bounda generate` alone**:

- an `on` that is not a [literal](/reference/conventions/#values-written-as-literals), and
  `export *`, which hides it;
- a directory in `policies/` that is no aggregate, and a folder named after the aggregate it is in,
  after a retired aggregate, or after a name an aggregate had before;
- an `index.ts` in `policies/<other-aggregate>/`, and a folder inside one.

A policy that exports no `on` and whose name gives no event gets a
[warning](/reference/conventions/checks/#what-the-generator-warns-about) from the generator, and the
start refuses it.

### Keys

A policy's key is its file's name in camelCase, with the folder's before it:
`policies/payment/refund-on-payment-failed.ts` is `paymentRefundOnPaymentFailed`. The runtime records
what was handled under it, so in one aggregate no two policies or processes share one. The same file
name in `policies/` and in `policies/payment/` gives two keys, so both may be there. Refused:

- a policy next to a process with the same key: `policies/checkout.ts` and `processes/checkout/`;
- two policies with the same key: `policies/payment-refund-on-payment-failed.ts` and
  `policies/payment/refund-on-payment-failed.ts`;
- a policy with a key that a process of the aggregate had in `formerly`, or that a retired one has:
  they keep what they handled under it;
- a policy that reacts to a renamed aggregate and, under a name that aggregate had, takes another's
  key.

## Process

**`processes/<process>/index.ts`**. See [processes](/guides/processes/).

```ts
// app/domain/order/processes/order-payment/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.order.OrderPlaced],
  completedBy: [events.order.OrderPaid, events.order.OrderCancelled],
  timeout: "48h",
});

export const state = ({ z, deadline }: Process.StateArgs) =>
  z.object({ reminders: z.int().default(0), nextReminder: deadline() });
```

| Export | | What it is |
| --- | --- | --- |
| `config` | required | `startedBy`, `completedBy` and `timeout` |
| `state` | optional | The schema of its state, [marked](/reference/conventions/aggregate/#marks-in-a-payload) as a payload is |
| `correlate` | optional | Which instance another aggregate's event belongs to |
| `restricted` | optional | The [basis it processes restricted data on](/personal-data/restricting/#processing-restricted-data-anyway) |
| `formerly` | optional | The names the process had, oldest first, as a [literal](/reference/conventions/#values-written-as-literals) ([renaming](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process)) |
| `retired` | alone or with `formerly` | `true` retires the process: its instances stay in the store and nothing runs them ([retiring](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process)) |

**`bounda generate` and the start refuse**, in the same words:

- a `formerly` that is empty, or that is not an array of strings, which the generator reads as
  literals;
- a name in `formerly` that is not a process's key, such as `orderPayment`; that is there twice; that a
  process of the aggregate has, this one included, current or retired; or that another lists.

**`bounda generate` refuses**:

- a process that is a file, or a directory without `index.ts`;
- a module in the directory other than `index.ts`, `state.upcast.ts`, `on-<event>.ts` and
  `at-<deadline>.ts`;
- a folder that is no other aggregate's: one named after the process's own aggregate, after a retired
  one, or after a name an aggregate had before;
- `export *`, which hides `formerly` and `retired`;
- a retired process whose `index.ts` exports anything but `retired` and `formerly`, or whose folder
  holds anything else.

**The start refuses**:

- a `retired` that is not `true`;
- a `config` or a `correlate` that names a retired event, a former name or a merged one;
- an event of another aggregate that the process listens to and cannot assign to an instance, by an
  id field in its payload or by `correlate`;
- a `state` or a `correlate` that is not a function.

## Event handler

**`processes/<process>/on-<event>.ts`**, and `processes/<process>/<other-aggregate>/on-<event>.ts`
for another aggregate's event. It exports `handler`. See [processes](/guides/processes/).

```ts
// app/domain/order/processes/order-payment/on-order-paid.ts
import type { Process } from "./+types/on-order-paid";

export const handler = async ({ event, commands }: Process.HandlerArgs) => {
  await commands.shipOrder({ orderId: event.aggregateId });
};
```

**`bounda generate` and the start refuse**:

- a handler for an event its aggregate does not have;
- a handler named after a retired event, or after one of its former names;
- two handlers of one process for one event, under two of its names;
- a handler named after a type [merged into another](/reference/conventions/#names).

## Deadline handler

**`processes/<process>/at-<deadline>.ts`**, one per field of the state declared with `deadline()`:
`nextReminder` runs `at-next-reminder.ts`. **`at-timeout.ts`** runs when the process's lifetime is
over. Each exports `handler`. See [deadlines](/guides/deadlines-and-delays/#deadlines).

```ts
// app/domain/order/processes/order-payment/at-next-reminder.ts
import type { Process } from "./+types/at-next-reminder";

export const handler = async ({ state, aggregateId, commands, after }: Process.DeadlineArgs) => {
  await commands.sendReminder({ orderId: aggregateId });
  return {
    reminders: state.reminders + 1,
    nextReminder: state.reminders < 2 ? after("24h") : null,
  };
};
```

**The start refuses** a `deadline()` field without its file, a file without its field, and a field
named `timeout`, which is the process's lifetime.

## State upcast

**`processes/<process>/state.upcast.ts`**, for a process that declares `state`. See [a process's
state](/guides/stored-state/#a-processs-state).

| Export | | What it is |
| --- | --- | --- |
| `upcasts` | required | A tuple of upcasters of the state, oldest version first, declared with `satisfies Process.StateUpcasts` or `as const` |
| `deadlines` | optional | Each name a `deadline()` field had before, to the field it is now, declared with `satisfies Process.RenamedDeadlines` or `as const` ([renaming a deadline](/guides/stored-state/#renaming-a-deadline)) |

**`bounda generate` and the start refuse** one that exports no `upcasts`, and one that exports
`formerly` or `retired`, which go in `index.ts`, or `merged`, which a state does not have. The generator
refuses any other export too, and `export *`.

**The start refuses**:

- one for a process without `state`;
- an `upcasts` that is not a non-empty array of functions;
- a `deadlines` that is not an object of strings, that renames a deadline to a field that is no
  `deadline()` of the state now, or that renames one the state has now, or `timeout`;
- an [upcaster that throws on a forgotten
  field](/reference/conventions/checks/#an-upcaster-that-cannot-read-null).
