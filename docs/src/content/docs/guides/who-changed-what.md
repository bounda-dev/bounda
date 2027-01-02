---
title: An audit log of who changed what and why, that cannot drift from the data
description: Record who made each change in a React Router app, what it changed and the reason they gave, in an audit log that never drifts from the real data. A working example on PostgreSQL.
---

You need an audit log that says who changed what and why, and that can never drift from the real data.
An audit table that your code fills beside each change drifts the first time someone forgets it. A
trigger in the database never forgets, but it sees rows: unless every request tells it, it does not know
who was signed in, or why they did it.

Bounda, a TypeScript framework with a package for React Router, turns it around: **the log is the data**.
A change is stored once, as an event that holds what changed, who did it and why. Your tables are built
from those events, and so is the audit log, so there is no second copy to keep in step.

This page adds it to a shop, where staff can change the total of an order if they say why. An order cut
by more than half is held by the app itself, and the log says whose change caused it.

## Start from a project

```bash
npm create bounda@latest shop -- --framework react-router --database postgresql
```

It comes with an order, a command that places it and a front page that lists them. Create the three
databases its `.env.example` names, set their addresses in `.env`, and add the files below. Nothing
registers them: a file's folder and name say what it is.

To add Bounda to an app you have, [set it up](/guides/react-router/#set-it-up) first, with
`@bounda-dev/postgresql` in place of `@bounda-dev/sqlite` and [this
configuration](/guides/history-and-erasure/#the-database-and-two-small-stores). Only what has to be
audited needs to go through it. In Next.js everything but the routes is the same: [connect
it](/guides/nextjs/#set-it-up), and drop the `app/` of the paths below.

## What changed, and why

Each kind of change is a file. This one keeps the total before, the total after and the reason:

```ts
// app/domain/order/order-total-changed.ts
import type { Event } from "./+types/order-total-changed";

export const payload = ({ z, person, personal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    from: z.number(),
    to: z.number(),
    reason: personal(z.string(), { category: "explanations" }),
  });

export const evolve = ({ event }: Event.EvolveArgs) => ({ total: event.payload.to });
```

```ts
// app/domain/order/order-held.ts
import type { Event } from "./+types/order-held";

export const payload = ({ z, person }: Event.PayloadArgs) =>
  z.object({ customerId: person(z.string()) });

export const evolve = () => ({ status: "held" as const });
```

`reason` is marked `personal` because staff write it freely, and it will end up saying something about the
customer. It is stored encrypted, and [goes if the customer asks to be
forgotten](/guides/history-and-erasure/); who changed what, and when, stays. Its
[category](/personal-data/categories/) says what you keep it for and until when, which is yours to decide.
Add it to `categories` in `bounda.personal-data.ts`:

```ts
explanations: {
  basis: "legitimate-interests",
  retention: "6y", // after the customer's last activity
  purposes: ["Explain why an order was changed"],
  holds: ["purchases"],
  sources: [{ kind: "third-party", name: "Our staff" }],
},
```

A command decides whether the change may happen, and does not take one without a reason:

```ts
// app/domain/order/commands/change-total.ts
import type { Command } from "./+types/change-total";

export const payload = ({ z, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.uuid()),
    total: z.number().positive(),
    reason: personal(z.string().trim().min(1, "Say why"), { category: "explanations" }),
  });

export const rejections = () => ({
  NotPlaced: "There is no such order",
  Held: "This order is held",
});

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  const { total, reason } = command.payload;
  if (state.status === undefined) return reject("NotPlaced");
  if (state.status === "held") return reject("Held");
  if (state.total === total) return [];
  return [
    events.orderTotalChanged({
      customerId: state.customerId,
      from: state.total,
      to: total,
      reason,
    }),
  ];
};
```

Neither file says who. Bounda writes it on every event, from [the request](#who-is-asking).

## What the app does by itself

Some changes are made by nobody in particular: a rule fires, a deadline passes. The log has to explain
those too. Here a [policy](/guides/policies/) holds an order whose total was cut by more than half:

```ts
// app/domain/order/policies/hold-on-order-total-changed.ts
import type { Policy } from "./+types/hold-on-order-total-changed";

export const handler = async ({ event, commands }: Policy.HandlerArgs) => {
  const { from, to } = event.payload;
  if (to < from / 2) await commands.holdOrder({ orderId: event.aggregateId });
};
```

```ts
// app/domain/order/commands/hold-order.ts
import type { Command } from "./+types/hold-order";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ orderId: notPersonal(z.uuid()) });

export const rejections = () => ({ NotPlaced: "There is no such order" });

export const handler = ({ state, events, reject }: Command.HandlerArgs) => {
  if (state.status === undefined) return reject("NotPlaced");
  if (state.status === "held") return [];
  return [events.orderHeld({ customerId: state.customerId })];
};
```

What a policy does carries on with the person whose change set it off, and [points at that
change](/concepts/ids-causation-and-correlation/). You pass nothing along.

## The log, as a table

A [read model](/guides/read-models/) is a table built from the events. This one has a row for each change:

```ts
// app/read/audit-log/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  changeId: f.string().primaryKey().notPersonal(),
  position: f.number(),
  orderId: f.string().index().notPersonal(),
  customerId: f.string().person(),
  at: f.date(),
  who: f.string().index().notPersonal(),
  what: f.string().notPersonal(),
  why: f.string().optional().personal({ category: "explanations" }),
  causedBy: f.string().optional().notPersonal(),
});
```

```ts
// app/read/audit-log/projections/order/every-change.ts
import type { Projection } from "./+types/every-change";

export const on = ["OrderPlaced", "OrderTotalChanged", "OrderHeld"];

const describe = (event: Projection.Args["event"]) => {
  switch (event.type) {
    case "OrderPlaced":
      return { what: `placed, for ${event.payload.total}` };
    case "OrderTotalChanged":
      return {
        what: `total changed from ${event.payload.from} to ${event.payload.to}`,
        why: event.payload.reason,
      };
    case "OrderHeld":
      return { what: "held" };
  }
};

export const project = async ({ event, table }: Projection.Args) => {
  const { actor, causationId, commandId } = event.metadata;
  await table.upsert({
    changeId: event.id,
    position: event.position,
    orderId: event.aggregateId,
    customerId: event.payload.customerId,
    at: new Date(event.timestamp),
    who: actor ?? "nobody",
    ...describe(event),
    // A change someone asked for is caused by its own command; any other, by an earlier event.
    ...(causationId === commandId ? {} : { causedBy: causationId }),
  });
};
```

And the list of orders that came with the project follows the same event, so its total is the one the log
ends with:

```ts
// app/read/orders/projections/order/order-total-changed.ts
import type { Projection } from "./+types/order-total-changed";

export const project = async ({ event, table }: Projection.Args) => {
  await table.update({ orderId: event.aggregateId }, { total: event.payload.to });
};
```

Two queries read the log: what happened to an order, and what someone did.

```ts
// app/read/audit-log/queries/changes-to-order.ts
import type { Query } from "./+types/changes-to-order";

export const payload = ({ z }: Query.PayloadArgs) => z.object({ orderId: z.uuid() });

export const repository = ({ table, orderId }: Query.RepositoryArgs) =>
  table.findMany({ where: { orderId }, orderBy: { field: "position", direction: "asc" } });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
```

```ts
// app/read/audit-log/queries/changes-by.ts
import type { Query } from "./+types/changes-by";

export const payload = ({ z }: Query.PayloadArgs) => z.object({ who: z.string().min(1) });

export const repository = ({ table, who }: Query.RepositoryArgs) =>
  table.findMany({
    where: { who },
    orderBy: { field: "position", direction: "desc" },
    limit: 100,
  });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
```

## Who is asking

The [middleware](/guides/react-router/#who-makes-a-request) names whoever is signed in, once for every
request, so no action can forget to:

```ts
// app/session.server.ts
// Your authentication: the id of the signed-in member of staff, or a thrown response without one.
export const requireStaff = async (_request: Request) => "staff-7";
```

In `app/root.tsx`, import it and give it to the middleware that is there:

```tsx
export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({ actor: ({ request }) => requireStaff(request) }),
];
```

Use an id and never a name or an email, because it stays in the history for good. Look the name up when
you show it.

## The page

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
  const changes = await context.get(bounda).queries.changesToOrder({ orderId: params.orderId });
  if (changes.length === 0) throw new Response("There is no such order", { status: 404 });
  return { changes };
};

export const action = async ({ request, params, context }: Route.ActionArgs) => {
  const form = await request.formData();
  try {
    await context.get(bounda).commands.changeTotal({
      orderId: params.orderId,
      total: Number(form.get("total")),
      reason: String(form.get("reason") ?? ""),
    });
  } catch (error) {
    return failure(error);
  }
  return null;
};

export default function Order({ loaderData, actionData }: Route.ComponentProps) {
  const { changes } = loaderData;
  return (
    <>
      <ol>
        {changes.map(({ changeId, at, who, what, why, causedBy }) => {
          const cause = changes.find((change) => change.changeId === causedBy);
          return (
            <li key={changeId}>
              {at.toISOString()}: {what}, by{" "}
              {cause ? `the app, because of "${cause.what}" by ${cause.who}` : who}
              {why && `. Why: ${why}`}
            </li>
          );
        })}
      </ol>
      <Form method="post">
        <input name="total" type="number" min="0.01" step="0.01" aria-label="New total" required />
        <input name="reason" aria-label="Why" required />
        <button type="submit">Change the total</button>
      </Form>
      {actionData && <p>{actionData.error}</p>}
    </>
  );
}
```

Run `npm run dev`, place an order of 100 on the front page and open `/orders/` and its id. Change the total
to 80, then to 30, with a reason each time:

```text
2026-12-28T15:20:11.402Z: placed, for 100, by staff-7
2026-12-28T15:20:34.118Z: total changed from 100 to 80, by staff-7. Why: Arrived a week late
2026-12-28T15:21:02.655Z: total changed from 80 to 30, by staff-7. Why: Half of it was broken
2026-12-28T15:21:02.731Z: held, by the app, because of "total changed from 80 to 30" by staff-7
```

The front page shows 30, from the same event.

## Test that nothing is missing

The last test compares the changes the log lists with every event an order has, so it fails when someone
adds one and forgets the log:

```ts
// tests/audit-log.test.ts
import { createTestApp } from "@bounda-dev/core/testing";
import { expect, it } from "vitest";
import { registry } from "../.bounda/registry.ts";
import { on } from "../app/read/audit-log/projections/order/every-change.ts";

const orderId = "018f6a5e-4c3c-7c1e-9d4b-0b2c4a1d8e01";

const placed = async () => {
  const { app } = await createTestApp({ registry });
  await app.as("bea").commands.placeOrder({ orderId, customerId: "ada", total: 100 });
  return app;
};

it("says who changed what and why, and what the app did because of it", async () => {
  const app = await placed();
  await app.as("leo").commands.changeTotal({ orderId, total: 30, reason: "Arrived broken" });
  await app.runUntilIdle();

  const [, change, held] = await app.queries.changesToOrder({ orderId });
  expect(change).toMatchObject({
    who: "leo",
    what: "total changed from 100 to 30",
    why: "Arrived broken",
  });
  expect(held).toMatchObject({ who: "leo", what: "held", causedBy: change?.changeId });
  expect(await app.queries.changesBy({ who: "leo" })).toHaveLength(2);
  await app.stop();
});

it("changes nothing without a reason", async () => {
  const app = await placed();
  await expect(
    app.as("leo").commands.changeTotal({ orderId, total: 80, reason: " " }),
  ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  await app.runUntilIdle();
  expect(await app.queries.changesToOrder({ orderId })).toHaveLength(1);
  await app.stop();
});

it("lists every kind of change an order can have", () => {
  const kinds = Object.keys(registry.aggregates.order.events).map(
    (name) => name.charAt(0).toUpperCase() + name.slice(1),
  );
  expect([...on].sort()).toEqual(kinds.sort());
});
```

Each new kind of change is one more name in `on` and one more `case`.

## Why it cannot drift

| | |
| --- | --- |
| Someone writes an action and forgets the log | There is nothing to remember. A command changes the order only by storing an event, and the event carries who and, here, why |
| The server stops halfway through a change | The event is stored whole or not at all, and [the tables catch up](/concepts/delivery-guarantees/) when it is back |
| Two people change one order at once | One goes first, and the other is decided again on the new total. Each `from` is the `to` before it |
| Someone adds a kind of change and leaves it out of the log | It is stored all the same, and the test above fails. Add it and [rebuild the log](/guides/rebuilding/) with `npx bounda rebuild auditLog`: its rows appear from the first one |
| Someone edits the log, or the orders, with SQL | The events still say what happened, and a rebuild puts the table back |
| The log should have had another column | Add it and rebuild. If the events hold it, it is there from the first day |

## What it does not do

- **It does not watch the tables you have.** It holds the changes that go through commands, from the day
  you use them. For a table that other programs write to directly, you still need a trigger.
- **It does not protect the events from whoever can write to the database.** They could alter one there
  and [nothing would tell](/reference/limitations/#a-database-someone-else-writes-to), since the history is
  not signed. Keep that access to the app and to who operates it.
- **It does not check who someone is.** It records the id your sign-in gives. A script or a job that gives
  none is `nobody` in the log, so [name it](/concepts/ids-causation-and-correlation/#who-acts) with
  `app.as("nightly-import")`.
- **It does not record who looked.** Reads change nothing, so they are not events. For personal data there
  is [an access log](/personal-data/access-log/).

Bounda is 0.x: [what is not there yet](/reference/limitations/) is worth reading before you rely on it. To
go further with the same history, [show how anything stood on a past
day](/guides/history-and-erasure/#the-history-as-a-table).
