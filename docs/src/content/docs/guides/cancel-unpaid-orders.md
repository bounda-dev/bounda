---
title: Cancel an unpaid order after 30 minutes, without a cron job or a queue
description: Give an order 30 minutes to be paid, cancel it on time if nobody does, and tell the customer. A working example for React Router and PostgreSQL, with no cron job and no separate queue.
---

An order has to be cancelled if it isn't paid within 30 minutes, and you don't want to run a cron job or
a separate queue for it. Checking the date whenever someone reads the order is not enough: nothing
happens at minute 30, so the stock stays held and no email goes out until somebody looks.

With Bounda the 30 minutes are two small files, and the wait is a row in the PostgreSQL you already have:

```ts
// app/domain/order/processes/payment-window/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.order.OrderPlaced],
  completedBy: [events.order.OrderPaid, events.order.OrderCancelled],
  timeout: "30m",
});
```

```ts
// app/domain/order/processes/payment-window/at-timeout.ts
import type { Process } from "./+types/at-timeout";

export const handler = async ({ aggregateId, commands }: Process.DeadlineArgs) => {
  await commands.cancelOrder({ orderId: aggregateId, reason: "not paid in time" });
};
```

An order placed starts the 30 minutes, and one paid or cancelled ends them. If neither happens,
`at-timeout.ts` runs. Your own server runs it, in the background, so there is nothing else to deploy.

The rest of this page is the app around those two files: paying, cancelling, the email and the page that
shows it.

## Start from a project

```bash
npm create bounda@latest shop -- --framework react-router --database postgresql
```

It comes with an order. The command `placeOrder` stores this event, which leaves the order `"placed"`:

```ts
// app/domain/order/order-placed.ts
import type { Event } from "./+types/order-placed";

export const payload = ({ z, person, personal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    total: z.number().positive(),
    deliveryNote: personal(z.string(), { category: "delivery" }).optional(),
  });

export const begin = ({ event }: Event.BeginArgs) => ({
  status: "placed" as const,
  customerId: event.payload.customerId,
  total: event.payload.total,
});
```

Create the three databases its `.env.example` names, set their addresses in `.env`, and
add the two files above and the ones below.

To add Bounda to an app you have, [set it up](/guides/react-router/#set-it-up) first, with
`@bounda-dev/postgresql` in place of `@bounda-dev/sqlite` and [this
configuration](/guides/history-and-erasure/#the-database-and-two-small-stores), and write an `OrderPlaced`
like that one and [the command](/guides/commands/) that stores it. Only the orders need to go through it.
In Next.js everything but the route is the same: [connect it](/guides/nextjs/#set-it-up), and drop the
`app/` of the paths below.

## Paid, cancelled, or owed a refund

What can happen to an order after it is placed, each a file:

```ts
// app/domain/order/order-paid.ts
import type { Event } from "./+types/order-paid";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ paymentId: notPersonal(z.string()) });

export const evolve = ({ event }: Event.EvolveArgs) => ({
  status: "paid" as const,
  paymentIds: [event.payload.paymentId],
});
```

```ts
// app/domain/order/order-cancelled.ts
import type { Event } from "./+types/order-cancelled";

export const payload = ({ z, person, notPersonal }: Event.PayloadArgs) =>
  z.object({ customerId: person(z.string()), reason: notPersonal(z.string()) });

export const evolve = () => ({ status: "cancelled" as const });
```

```ts
// app/domain/order/refund-owed.ts
import type { Event } from "./+types/refund-owed";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ paymentId: notPersonal(z.string()) });

export const evolve = ({ event, state }: Event.EvolveArgs) => ({
  paymentIds: [...(state.paymentIds ?? []), event.payload.paymentId],
});
```

Two commands decide which one it is. The order itself has the last word, so one that is paid is never
cancelled, whatever the clock says:

```ts
// app/domain/order/commands/cancel-order.ts
import type { Command } from "./+types/cancel-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.uuid()), reason: notPersonal(z.string()) });

export const rejections = () => ({ NotUnpaid: "Only an unpaid order can be cancelled" });

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.status !== "placed") return reject("NotUnpaid");
  return [
    events.orderCancelled({ customerId: state.customerId, reason: command.payload.reason }),
  ];
};
```

```ts
// app/domain/order/commands/pay-order.ts
import type { Command } from "./+types/pay-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.uuid()), paymentId: notPersonal(z.string().min(1)) });

export const rejections = () => ({ NotPlaced: "There is no such order" });

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  const { paymentId } = command.payload;
  if (state.status === undefined) return reject("NotPlaced");
  if (state.paymentIds?.includes(paymentId)) return []; // the provider told you twice
  if (state.status === "placed") return [events.orderPaid({ paymentId })];
  return [events.refundOwed({ paymentId })];
};
```

The last line is the case that costs money when it is forgotten: the customer pays at minute 29 and your
payment provider tells you at minute 31. The order stays cancelled, and the payment is on record to be
refunded. So is a second payment for an order already paid.

## The email, at minute 30

What the app needs from outside is an interface, a [port](/guides/ports/), and a file that fulfils it.
This one prints; yours calls your email provider:

```ts
// app/domain/order/mailer.ts
export interface MailerArgs {
  readonly customerId: string;
  readonly text: string;
  readonly idempotencyKey: string;
}

export interface Mailer {
  (args: MailerArgs): Promise<void>;
}
```

```ts
// app/domain/order/infrastructure/mailer/console.ts
import type { Mailer } from "../../mailer";

export default (async ({ customerId, text, idempotencyKey }) => {
  console.log(`to ${customerId}: ${text} (${idempotencyKey})`);
}) satisfies Mailer;
```

A [policy](/guides/policies/) sends it once the order is cancelled:

```ts
// app/domain/order/policies/tell-customer-on-order-cancelled.ts
import type { Policy } from "./+types/tell-customer-on-order-cancelled";

export const handler = async ({ event, mailer, idempotencyKey }: Policy.HandlerArgs) => {
  await mailer({
    customerId: event.payload.customerId,
    text: `Your order ${event.aggregateId} was cancelled: ${event.payload.reason}`,
    idempotencyKey,
  });
};
```

Pass `idempotencyKey` on to your provider. It is the same if the server stops halfway and the policy runs
again, so [the customer gets one email](/guides/calling-the-outside-world/).

Releasing the stock is another file like this one, and so is giving the money back:
`send-money-back-on-refund-owed.ts`.

## The page

A [read model](/guides/read-models/) keeps the status of each order in a table:

```ts
// app/read/payment-status/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  orderId: f.string().primaryKey().notPersonal(),
  status: f.string().notPersonal(),
});

export const holdsPersonalData = false; // a status says nothing of the customer
```

```ts
// app/read/payment-status/projections/order/every-change.ts
import type { Projection } from "./+types/every-change";

export const on = ["OrderPlaced", "OrderPaid", "OrderCancelled"];

const STATUS = { OrderPlaced: "waiting for payment", OrderPaid: "paid", OrderCancelled: "cancelled" };

export const project = async ({ event, table }: Projection.Args) => {
  await table.upsert({ orderId: event.aggregateId, status: STATUS[event.type] });
};
```

```ts
// app/read/payment-status/queries/payment-status.ts
import type { Query } from "./+types/payment-status";

export const payload = ({ z }: Query.PayloadArgs) => z.object({ orderId: z.uuid() });

export const repository = ({ table, orderId }: Query.RepositoryArgs) =>
  table.findMany({ where: { orderId } });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData[0]?.status ?? null;
```

And one route shows it. Its button stands for your payment provider: in your app, `payOrder` is
dispatched from the webhook that says the payment went through.

```ts
// app/routes.ts
import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("orders/:orderId", "routes/order.tsx"),
] satisfies RouteConfig;
```

```tsx
// app/routes/order.tsx
import { bounda, failure } from "@bounda-dev/react-router/app";
import { Form } from "react-router";
import type { Route } from "./+types/order";

export const loader = async ({ params, context }: Route.LoaderArgs) => {
  const { orderId } = params;
  const status = await context.get(bounda).queries.paymentStatus({ orderId });
  if (status === null) throw new Response("There is no such order", { status: 404 });
  return { status };
};

export const action = async ({ params, context }: Route.ActionArgs) => {
  const { orderId } = params;
  try {
    await context.get(bounda).commands.payOrder({ orderId, paymentId: crypto.randomUUID() });
  } catch (error) {
    return failure(error);
  }
  return null;
};

export default function Order({ loaderData, actionData }: Route.ComponentProps) {
  return (
    <>
      <p>This order is {loaderData.status}.</p>
      {loaderData.status === "waiting for payment" && (
        <Form method="post">
          <button type="submit">Pay</button>
        </Form>
      )}
      {actionData && <p>{actionData.error}</p>}
    </>
  );
}
```

Run `npm run dev`, place two orders on the front page and open each at `/orders/` and its id. Pay one.
Half an hour later the other is cancelled and the email is in the terminal. With `timeout: "1m"` you wait
one minute instead, for the orders placed from then on.

## Test the 30 minutes without waiting for them

A test has a clock of its own, which moves when you say so:

```ts
// tests/unpaid-orders.test.ts
import { createTestApp } from "@bounda-dev/core/testing";
import { expect, it } from "vitest";
import { registry } from "../.bounda/registry.ts";

const orderId = "018f6a5e-4c3c-7c1e-9d4b-0b2c4a1d8e01";
const MINUTE = 60_000;

const placed = async () => {
  const emails: string[] = [];
  const mailer = async ({ text }: { readonly text: string }) => void emails.push(text);
  const { app, clock } = await createTestApp({ registry, ports: { order: { mailer } } });
  await app.commands.placeOrder({ orderId, customerId: "ada", total: 42 });
  await app.runUntilIdle();
  return { app, clock, emails };
};

it("cancels an order nobody paid, at minute 30 and not before", async () => {
  const { app, clock, emails } = await placed();
  clock.advance(29 * MINUTE);
  await app.runUntilIdle();
  expect(await app.queries.paymentStatus({ orderId })).toBe("waiting for payment");

  clock.advance(MINUTE);
  await app.runUntilIdle();
  expect(await app.queries.paymentStatus({ orderId })).toBe("cancelled");
  expect(emails).toEqual([`Your order ${orderId} was cancelled: not paid in time`]);

  // The payment arrives late: the order stays cancelled.
  await app.commands.payOrder({ orderId, paymentId: "pay_1" });
  await app.runUntilIdle();
  expect(await app.queries.paymentStatus({ orderId })).toBe("cancelled");
  await app.stop();
});

it("leaves a paid order alone", async () => {
  const { app, clock, emails } = await placed();
  await app.commands.payOrder({ orderId, paymentId: "pay_1" });
  clock.advance(60 * MINUTE);
  await app.runUntilIdle();
  expect(await app.queries.paymentStatus({ orderId })).toBe("paid");
  expect(emails).toEqual([]);
  await app.stop();
});
```

## What happens when

| | |
| --- | --- |
| The server restarts, or is down at minute 30 | The wait is in PostgreSQL, so none is lost. What came due meanwhile is cancelled once a server is up and has had [its first request](#what-it-does-not-do) |
| Several servers run | [One of them](/guides/deployment/#more-than-one-instance) takes each order that is due |
| The payment is stored just before minute 30 | The order is paid. The runtime handles what was stored first, and `cancelOrder` refuses a paid order anyway |
| You change `"30m"` to `"1h"` | Orders placed from then on get an hour. Those already waiting keep their 30 minutes |
| The customer needs a reminder at minute 20 | The process keeps a second [deadline](/guides/deadlines-and-delays/#deadlines) |
| Cancelling fails, or the email does | It is tried again, and after the last try it is [kept for you](/guides/dead-letters/) to look at |

## What it does not do

- **It needs a process that stays up**, such as `npm start` in a container. On serverless functions
  nothing runs between requests, so something has to wake it: [a timer of your
  platform](/guides/deployment/#roles). [On Cloudflare](/adapters/cloudflare/#how-it-runs), and with
  [Next.js on Vercel](/guides/nextjs-hosting/#on-vercel), that is built in.
- **With React Router, it does not start before the first request.** Bounda starts when the first page is
  asked for, so after a deploy at night nothing is cancelled until someone comes in. Point your
  platform's health check at a page of the app, or run [a worker of its
  own](/guides/react-router-hosting/#development-and-production-on-node).
- **It does not close the payment at your provider.** Whoever has its payment page open can still pay, so
  let that page expire too, and refund what arrives late.
- **It does not reach the orders you already have**, neither those in tables of your own nor those placed
  before you deployed these files: [a process starts with what happens after
  it](/guides/reacting-to-events/#reactions-start-when-they-are-deployed). The ones placed with
  `placeOrder` you can cancel once, with `cancelOrder`.

Bounda is 0.x: [what is not there yet](/reference/limitations/) is worth reading before you rely on it.
[Deadlines are state](/concepts/deadlines-are-state/) explains why it has no timer to schedule or cancel.
