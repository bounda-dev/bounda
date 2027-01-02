---
title: Bounda with Next.js
description: Wrap next.config.ts, export one client, and call commands from Server Actions and queries from Server Components.
---

`@bounda-dev/nextjs` is Bounda's integration for the App Router of Next.js 16 or newer, with Turbopack
or webpack. It does for you what [any host does](/guides/serving-requests/): it generates the types,
starts the app with the server, and gives you a client to call from any server code, as you call your
database today.

The quickest start is a new project:

```bash
npm create bounda@latest my-app -- --framework nextjs
```

This page is about the code you write. How the app runs, its logs, several tenants and Vercel are in
[hosting it](/guides/nextjs-hosting/).

## Set it up

To add Bounda to an existing Next.js app, with [Node](https://nodejs.org) 22.18 or newer:

```bash
npm install @bounda-dev/core @bounda-dev/nextjs @bounda-dev/sqlite
npm install -D @bounda-dev/cli
```

Wrap your configuration, outside any other wrapper:

```ts
// next.config.ts
import { withBounda } from "@bounda-dev/nextjs";

export default withBounda({
  // your configuration, or the function that returns it
});
```

Say where the data is kept, at the root of the project:

```ts
// bounda.config.ts
import { defineConfig } from "@bounda-dev/core/config";
import { sqlite } from "@bounda-dev/sqlite";

export default defineConfig({ storage: sqlite({ path: "./data/app.db" }) });
```

Export the client from a module of your own, beside the ones for your database and your sessions:

```ts
// lib/bounda.ts
import { createBounda } from "@bounda-dev/nextjs/server";
import { currentUser } from "./session";

export const bounda = createBounda({
  actor: async () => (await currentUser())?.id,
});
```

`currentUser` stands for your authentication here and below:

```ts
// lib/session.ts
import { redirect } from "next/navigation";

export interface User {
  readonly id: string;
}

// Yours reads the session's cookie, and answers undefined for a visitor who is not signed in.
export const currentUser = async (): Promise<User | undefined> => ({ id: "ada" });

export const requireUser = async (): Promise<User> => (await currentUser()) ?? redirect("/sign-in");
```

And keep out of git your secrets, what is generated and what is stored:

```bash
# .gitignore
.env
.bounda/
**/+types/
/data/
/keys/
/ledger/
```

Your `tsconfig.json` and your lint configuration stay as they are.

Then write your first modules. For a set that works, make a new project as above beside
yours and copy its `domain/`, `read/`, `bounda.personal-data.ts` and `bounda.config.ts`, and the
`BOUNDA_MASTER_KEY` of its `.env`. They are the order this page uses, and [getting
started](/getting-started/#what-a-module-looks-like) goes through it. Its configuration also names [where
the keys live](/personal-data/keys/), which an app with [personal data](/personal-data/) needs.

### Where the modules go

They sit beside your routes, not among them:

```
app/        the routes of Next.js, and nothing else
domain/     aggregates
read/       read models
lib/        bounda.ts, session.ts
```

If your project has a `src/` folder, all four go in it, and `bounda.config.ts` stays at the root.

The rest of these docs write `app/domain/` and `app/read/`, where other projects keep them. In Next.js
read them as `domain/` and `read/`: inside `app/`, a module named `route.ts` would become a public
address.

### What `withBounda` does

- It runs `bounda generate` when `next dev` or `next build` starts, and `next dev` runs it again after
  every change. You keep no generator running on the side.
- It starts the app [with the server](/guides/nextjs-hosting/#in-production), before the first visit.
- It stops `next` and says why when the layout breaks a
  [convention](/reference/conventions/checks/#in-bounda-generate) or there is no `bounda.config.ts`.

## Server Actions dispatch

```ts
// app/orders/actions.ts
"use server";

import { type Failure, failure } from "@bounda-dev/nextjs/server";
import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";
import { requireUser } from "@/lib/session";

export interface RefusedOrder extends Failure {
  readonly total: string;
}

export const placeOrder = async (
  _state: RefusedOrder | null,
  form: FormData,
): Promise<RefusedOrder> => {
  const user = await requireUser();
  const total = String(form.get("total") ?? "");
  try {
    await bounda.commands.placeOrder({
      orderId: crypto.randomUUID(),
      customerId: user.id,
      total: Number(total),
    });
  } catch (error) {
    return { ...failure(error), total };
  }
  redirect("/orders");
};
```

- **Check who is there in every action**, as Next.js asks: anyone can call one, not only your form.
  `actor` says who acts, not whether they may.
- **Return what was typed.** React empties a form once its action ends, a refused one included, so the
  action sends `total` back for the form to show again.

The form shows what went wrong:

```tsx
// app/orders/new/order-form.tsx
"use client";

import { useActionState } from "react";
import { placeOrder } from "../actions";

export function OrderForm() {
  const [refused, action, pending] = useActionState(placeOrder, null);
  return (
    <form action={action}>
      <label>
        Total
        <input name="total" type="number" step="0.01" defaultValue={refused?.total} required />
      </label>
      {refused && <p role="alert">{refused.errors.total?.[0] ?? refused.message}</p>}
      <button type="submit" disabled={pending}>
        Place order
      </button>
    </form>
  );
}
```

```tsx
// app/orders/new/page.tsx
import { OrderForm } from "./order-form";

export default function NewOrder() {
  return <OrderForm />;
}
```

A command resolves once the read models that project its events have reached them, so the page
`redirect` lands on already shows the order. The wait is bounded: see [reading your own
writes](/guides/deployment/#reading-your-own-writes).

## Server Components query

```tsx
// app/orders/page.tsx
import { Suspense } from "react";
import { bounda } from "@/lib/bounda";
import { requireUser } from "@/lib/session";

async function Orders() {
  const user = await requireUser();
  const { orders } = await bounda.queries.listOrders({ customerId: user.id });
  return (
    <ul>
      {orders.map((order) => (
        <li key={order.orderId}>{order.total}</li>
      ))}
    </ul>
  );
}

export default function OrdersPage() {
  return (
    <Suspense fallback={<p>Loading your orders</p>}>
      <Orders />
    </Suspense>
  );
}
```

**The `<Suspense>` is Next.js's rule**, not Bounda's: a project with `cacheComponents`, as
`create-bounda` makes, and `create-next-app` since Next.js 16.4, does not build when a page reads data
outside one.

`commands` and `queries` are typed from your modules: payloads, options and results are checked where
you call them. The client is the same `BoundaClient` every host gives. Besides those two it has
`forget`, [`events`](/guides/reading-the-stream/), `deadLetters` and the rest.

It works in Server Components, Server Actions and route handlers. In a Client Component the build fails,
since the module is server-only. In a script or a seed, outside a request, use
[`boot()`](/guides/deployment/#booting).

### What Next.js keeps a copy of

Every call waits for a request, so what it reads is never prerendered or cached, and a person you
[forget](/personal-data/forgetting/) is gone from the next page. A call inside `"use cache"` fails.

With `partialPrefetching`, which those projects turn on too, a `<Link>` on screen to a page runs none of
its queries: they run on the click.

The exception is a route with `dynamic = "force-static"`, which projects without `cacheComponents` can
have. Next.js stores that page with what it read and serves it to everyone. A forgetting does not reach
that copy, which stays until the next deploy. If the page shows personal data, give the route a
`revalidate`, or call `revalidatePath` after you forget someone.

## Errors from the domain

`failure(error)` turns what a command is expected to throw into what the form shows:

| | |
|---|---|
| `message` | What was refused, in every case |
| `errors` | The messages of each field that did not validate, by its path joined with dots, as in `address.city`. Under `""`, those of the payload as a whole |
| `rejected` | The code of the command's [rejection](/guides/commands/), when its handler rejected it |

It takes [the same refusals](/reference/errors/#in-the-hosts-bounda-brings) as in React Router: a
payload that does not validate, a rejection, a restricted person, a frozen tenant. Anything else is
thrown again, for your `error.tsx`, and so is what `redirect()` throws.

**To tell one outcome from another, reject the command with a code.** Outside `next dev`, an error of a
class of your own that a handler throws reaches the action [without its
fields](/guides/nextjs-hosting/#what-reaches-the-logs).

## Who makes a request

Every event can say who acted, in its metadata's `actor` ([who
acts](/concepts/ids-causation-and-correlation/#who-acts)). `createBounda` takes the function that names
them. It may read `cookies()` and `headers()`, and every command the request dispatches records what it
returns, along with the events that command leads to.

- **Return an id, never a name or an email.** Events keep it in the clear and are never deleted.
- **Nobody is `undefined`**, such as a visitor who is not signed in. Without an `actor`, every request
  acts as nobody.
- **It runs once per page, and once per call in an action or a route handler**, so keep it cheap: read
  the session, not a profile.
- **When it throws**, as with `redirect("/sign-in")`, the request gets what it threw. That and a name
  that is no string of 1 to 255 characters go to the [host log](/personal-data/host-log/).
- **A webhook acts as whoever you name.** `bounda.as("stripe")` does not ask `actor`:

```ts
// app/api/orders/route.ts
import { failure } from "@bounda-dev/nextjs/server";
import { bounda } from "@/lib/bounda";

export const POST = async (request: Request) => {
  const token = process.env.PARTNER_TOKEN;
  if (!token || request.headers.get("authorization") !== `Bearer ${token}`) {
    return new Response(null, { status: 401 });
  }
  try {
    await bounda.as("partner").commands.placeOrder(await request.json());
  } catch (error) {
    return Response.json(failure(error), { status: 422 });
  }
  return new Response(null, { status: 201 });
};
```

The command's schema validates the body, so the route does not have to. To answer each refusal with a
status of its own, go by the error's `code`: [the status of each](/reference/errors/#over-http).

## Retrying a request safely

A request that times out on the way back, or a form submitted twice, dispatches its command twice. An
[idempotency key](/guides/idempotent-commands/) makes the second arrival answer what the first did,
without running the command again.

### From a script or another service

Nothing to write: send the `Idempotency-Key` header, and each command the request dispatches takes a key
from it and from its own name, under `bounda.as(…)` too.

- The retry has to send the same payload, so the id of what it creates comes from the caller, not from
  the route.
- A request that dispatches one command twice passes [a key for
  each](/guides/idempotent-commands/#two-dispatches-of-one-command).

### From a form

A browser sends no such header, so the form carries the key, and the id of what it creates. The page
makes both:

```tsx
// app/orders/new/page.tsx
import { connection } from "next/server";
import { Suspense } from "react";
import { OrderForm } from "./order-form";

async function FreshOrderForm() {
  await connection(); // a prerendered page would give every visitor the same two
  return <OrderForm orderId={crypto.randomUUID()} idempotencyKey={crypto.randomUUID()} />;
}

export default function NewOrder() {
  return (
    <Suspense>
      <FreshOrderForm />
    </Suspense>
  );
}
```

The form sends them back:

```tsx
// app/orders/new/order-form.tsx
"use client";

import { useActionState } from "react";
import { placeOrder } from "../actions";

export interface OrderFormProps {
  readonly orderId: string;
  readonly idempotencyKey: string;
}

export function OrderForm({ orderId, idempotencyKey }: OrderFormProps) {
  const [refused, action, pending] = useActionState(placeOrder, null);
  return (
    <form action={action}>
      <input type="hidden" name="orderId" value={orderId} />
      <input
        type="hidden"
        name="idempotencyKey"
        value={refused?.idempotencyKey ?? idempotencyKey}
      />
      <label>
        Total
        <input name="total" type="number" step="0.01" defaultValue={refused?.total} required />
      </label>
      {refused && <p role="alert">{refused.errors.total?.[0] ?? refused.message}</p>}
      <button type="submit" disabled={pending}>
        Place order
      </button>
    </form>
  );
}
```

And the action passes the key, with a fresh one for the form it refuses, since what the user corrects is
a new request:

```ts
// app/orders/actions.ts
"use server";

import { type Failure, failure } from "@bounda-dev/nextjs/server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";
import { requireUser } from "@/lib/session";

export interface RefusedOrder extends Failure {
  readonly total: string;
  readonly idempotencyKey: string;
}

export const placeOrder = async (
  _state: RefusedOrder | null,
  form: FormData,
): Promise<RefusedOrder> => {
  const user = await requireUser();
  const total = String(form.get("total") ?? "");
  try {
    await bounda.commands.placeOrder(
      { orderId: String(form.get("orderId")), customerId: user.id, total: Number(total) },
      { idempotencyKey: String(form.get("idempotencyKey")) },
    );
  } catch (error) {
    return { ...failure(error), total, idempotencyKey: crypto.randomUUID() };
  }
  revalidatePath("/orders/new"); // the Back button would bring this form back with the same two
  redirect("/orders");
};
```

## Exporting a person's data

A route handler answers a person's [export](/personal-data/exporting/) as a JSON file to save, streamed
as it is read, however long their history:

```ts
// app/account/export/route.ts
import { personalDataExportResponse } from "@bounda-dev/nextjs/server";
import { bounda } from "@/lib/bounda";
import { requireUser } from "@/lib/session";

export const GET = async () => {
  const user = await requireUser();
  return personalDataExportResponse(bounda, user.id);
};
```

**Link to it with `<a>`, not with `<Link>`.** In production `<Link>` asks for the route as soon as the
link is on screen: an export nobody wanted, and one more in the [access
log](/personal-data/access-log/).

- The file is named `personal-data.json`, which names no person, and `cache-control: no-store` keeps any
  cache from storing it. Never give the route `dynamic = "force-static"`, which would.
- A third argument, a `ResponseInit`, adds to the response, its headers over these. It also takes `laws`,
  the [laws the export is asked under](/personal-data/exporting/#the-laws-it-is-asked-under), which an
  app under two or more has to name.
- What may quote someone else [reads `null`](/personal-data/exporting/#someone-elses-data).
  `includeWithheld` opens it: for a route where you review an export, never for the person's own
  download.
- A refusal, such as an empty id, rejects before there is a response. If the person is forgotten while
  the file is read, the download breaks off and what was saved is not valid JSON.

## Handing a tenant back

`tenantExportResponse` answers a whole [tenant's export](/personal-data/handing-back-a-tenant/), as JSON
Lines. [Freeze the tenant](/personal-data/freezing-a-tenant/) first. The file holds every person's data:
guard the route as your most sensitive one.

```ts
// app/admin/export/route.ts
import { tenantExportResponse } from "@bounda-dev/nextjs/server";
import { bounda } from "@/lib/bounda";
import { requireOperator } from "@/lib/session";

export const GET = async () => {
  const operator = await requireOperator();
  return tenantExportResponse(bounda.as(operator.id), operator.tenant);
};
```

The link, the caches and the third argument are as [above](#exporting-a-persons-data), without `laws` or
`includeWithheld`. A download that broke off has no `end` line, and `readTenantExport` and `bounda
check-tenant-export` refuse it.

## When the client goes away

A command keeps going when the browser closes the tab, so that the user never wonders whether half of it
happened. In a route handler that should give up with its request, pass the request's signal:

```ts
await bounda.commands.placeOrder(payload, { signal: request.signal });
```

The command can be withdrawn until its events start being stored. The dispatch then rejects with the
signal's reason.
