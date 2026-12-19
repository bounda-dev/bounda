---
title: Policies
description: "When this event happens, do that: one file, named after both."
---

A policy reacts to an event with commands, and remembers nothing. The name of its file says which
event, so this one runs on `OrderPaid`:

```ts
// app/domain/order/policies/issue-invoice-on-order-paid.ts
import type { Policy } from "./+types/issue-invoice-on-order-paid";

export const handler = async ({ event, commands }: Policy.HandlerArgs) => {
  await commands.issueInvoice({ orderId: event.aggregateId, method: event.payload.method });
};
```

## Which event it reacts to

`<action>-on-<event>.ts` names the event, the longest one the name ends with:
`put-on-hold-on-payment-failed.ts` reacts to `PaymentFailed`. A policy whose name ends with no event,
or that reacts to several, exports them as `on`, a string or an array of strings written as literals
and declared alone in a `const` statement of its own:

```ts
export const on = ["OrderPaid", "OrderCancelled"];
```

`bounda generate` reads it to type `event` with each event it names.

- A name in an event's [`formerly`](/guides/renaming-events/#renaming-an-event-type) names the event
  it became. One in its `merged` is refused, since the policy would react to every event of the type
  it was merged into ([merging event types](/guides/merging-events/#merging-event-types)).
- The generator refuses an `on` it cannot read, and one that names an event the aggregate does not
  have, has retired, renamed or merged into another. The start refuses a policy whose `on` is no
  longer what the generator read ([conventions](/reference/conventions/checks/#a-literal-that-changed)).
- A policy that has `-on-` but names no event and exports no `on`, a misspelling most likely, gets a
  warning.

A policy that reacts to another aggregate's event sits in a folder named after that aggregate:
`app/domain/order/policies/payment/cancel-order-on-payment-failed.ts` is an `order` policy that
reacts to `payment`'s `PaymentFailed`. Its key carries the aggregate, `paymentCancelOrderOnPaymentFailed`,
so it never collides with an `order` policy of the same name. The policies and processes of an
aggregate need distinct keys, since the key is what the runtime records a handled event under,
and a policy cannot be named after an aggregate
([what the generator refuses](/reference/conventions/reactions/#keys)).

## What it can do

Policies dispatch through `commands`, the typed facade of every command in the app. A command can
be delayed: `commands.sendReminder({ orderId }, { delay: "24h" })`. The call's type follows: one
with `delay` resolves with `scheduled: true` and `executeAt`, one without with what the command
decided (`eventTypes`, and `position` from `app.commands`), with no scheduled case to rule out
first; see [delaying a command](/guides/deadlines-and-delays/#delaying-a-command).

A policy receives the aggregate's ports next to `event` and `commands`: an `order` policy
gets `order`'s, also when it reacts to another aggregate's event.

```ts
// app/domain/order/policies/notify-on-order-placed.ts
import type { Policy } from "./+types/notify-on-order-placed";

export const handler = async ({ event, mailer, idempotencyKey }: Policy.HandlerArgs) => {
  await mailer.send({
    to: event.payload.customerId,
    text: `Order ${event.aggregateId} placed`,
    idempotencyKey,
  });
};
```

A policy that exports `delay` (`export const delay = "1m"`, or `asDuration(...)` for a value
from the environment) runs that long after the event instead of as soon as it is read; see
[delaying a policy](/guides/deadlines-and-delays/#delaying-a-policy).

A policy runs after the events it reacts to are stored, and at least once, with an inbox
([what the runtime promises](/guides/reacting-to-events/#what-the-runtime-promises)): a call it
makes must be safe to repeat.
