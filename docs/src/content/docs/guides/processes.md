---
title: Processes
description: Follow one aggregate over time, with a state, deadlines and a timeout.
---

A process follows an instance of its aggregate over time. `index.ts` says which events start and
complete it and how long it may stay open; `on-<event>.ts` handles an event while it is open;
`at-<deadline>.ts` runs when a deadline of its state comes due, and `at-timeout.ts` when the time
is up. `config` receives every event of the app by aggregate, `events.order.OrderPlaced`, so a
process can start, continue or finish on another aggregate's events. A handler returns only the
fields of the state that change, or nothing.

```ts
// app/domain/order/processes/order-payment/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.order.OrderPlaced],
  completedBy: [events.order.OrderPaid, events.order.OrderCancelled],
  timeout: "48h",
});

export const state = ({ z, deadline, instant }: Process.StateArgs) =>
  z.object({ reminders: z.int().default(0), nextReminder: deadline(), paidAt: instant() });
```

A field of the state declared with `deadline()` is a deadline, and `at-<field>.ts` is its handler:
`nextReminder` runs `at-next-reminder.ts`, which receives `Process.DeadlineArgs`. `instant()`
declares a moment the process only records, and runs nothing. The name `timeout` is kept for
`config.timeout`, whose handler is `at-timeout.ts`. A `deadline()` and its `at-` file must come in
pairs ([what boot refuses](/reference/conventions/reactions/#deadline-handler)). How a handler sets, moves and cancels a
deadline, and when each runs, is in [deadlines](/guides/deadlines-and-delays/#deadlines).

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

A handler for another aggregate's event sits in a folder named after that aggregate,
`processes/order-payment/payment/on-payment-failed.ts`. Such an event carries that aggregate's id,
not the order's. When its payload declares the order's id field, `orderId` (or the `aggregateId`
of the order's `state.ts`), it belongs to the instance that field names, and to none when it is
`null`: nothing else to write. Boot reads the field from a plain `z.object`; behind a
`.transform()` what is stored cannot be read, so such an event needs `correlate`. Otherwise `index.ts` says which instance it belongs to in
`correlate`, which gets `from` and returns `from.<aggregate>.<Event>(…)` for each such event: a
function from the event to the id of the process's own aggregate, or `null` to ignore it. It
also overrides the id field. Boot refuses an event of another aggregate the process listens to
with neither.

```ts
export const correlate = ({ from }: Process.CorrelateArgs) => [
  from.shipping.ParcelLost((event) => event.payload.reference),
];
```

What happens to an event no open instance takes, and how the state a handler returns is checked,
is in [which instance an event reaches](/guides/reacting-to-events/#which-instance-an-event-reaches).
When the state changes shape after instances stored it, `state.upcast.ts` next to `index.ts`
brings the old states up to date as they are loaded: see
[a process's state](/guides/stored-state/#a-processs-state).

Every handler of the process, the `at-` ones included, receives the aggregate's ports,
as its commands and policies do.
