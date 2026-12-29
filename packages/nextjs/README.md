# @bounda-dev/nextjs

The Next.js integration of [Bounda](https://github.com/bounda-dev/bounda), the event sourcing and
CQRS framework for TypeScript. It is not on npm yet.

For the App Router, on Next.js 16 or newer, with Turbopack or webpack, in a server that stays up or
[on Vercel](#on-vercel).

## Set it up

Wrap the configuration. `next dev` and `next build` then run `bounda generate` first, and `next dev`
again whenever you change the project:

```ts
// next.config.ts
import { withBounda } from "@bounda-dev/nextjs";

export default withBounda({
  // your configuration
});
```

Export the client from a module of your own:

```ts
// lib/bounda.ts
import { createBounda } from "@bounda-dev/nextjs/server";
import { auth } from "./auth";

export const bounda = createBounda({ actor: async () => (await auth())?.user?.id });
```

Bounda's modules go beside your routes, not among them: `domain/` and `read/` next to `app/`, or in
`src/` when `app/` is there. `bounda.config.ts` stays at the root.

## Use it

```ts
// app/orders/actions.ts
"use server";

import { type Failure, failure } from "@bounda-dev/nextjs/server";
import { redirect } from "next/navigation";
import { bounda } from "@/lib/bounda";
import { requireUser } from "@/lib/session";

export const placeOrder = async (_state: Failure | null, form: FormData): Promise<Failure> => {
  await requireUser(); // `actor` says who acts, not whether they may
  const orderId = crypto.randomUUID();
  try {
    await bounda.commands.placeOrder({ orderId, product: String(form.get("product")) });
  } catch (error) {
    return failure(error);
  }
  redirect(`/orders/${orderId}`);
};
```

```tsx
// app/orders/form.tsx
"use client";

import { useActionState } from "react";
import { placeOrder } from "./actions";

export const OrderForm = () => {
  const [state, action, pending] = useActionState(placeOrder, null);
  return (
    <form action={action}>
      <input name="product" aria-label="Product" />
      {state && <p role="alert">{state.errors.product?.[0] ?? state.message}</p>}
      <button disabled={pending}>Place order</button>
    </form>
  );
};
```

```tsx
// app/orders/[orderId]/page.tsx
import { Suspense } from "react";
import { bounda } from "@/lib/bounda";

async function Order({ params }: Pick<PageProps<"/orders/[orderId]">, "params">) {
  const order = await bounda.queries.orderDetails({ orderId: (await params).orderId });
  return <h1>{order?.product}</h1>;
}

export default function OrderPage({ params }: PageProps<"/orders/[orderId]">) {
  return (
    <Suspense fallback={<p>Loading your order</p>}>
      <Order params={params} />
    </Suspense>
  );
}
```

- With `cacheComponents`, which `create-next-app` turns on since Next.js 16.4, a page that queries
  outside `<Suspense>` does not build. Without it, the page can query directly.
- A command resolves once the read models reflect it, so the page a redirect lands on does too.
- Every call waits for a request, so what it reads is never prerendered, and a call inside
  `"use cache"` fails the build.
- A route with `dynamic = "force-static"`, which a project without `cacheComponents` can have, is the
  exception: Next.js stores the page and serves that copy to everyone. If it shows personal data, a forgetting does not reach the copy, which stays
  until the next deploy: give the route a `revalidate`, or call `revalidatePath` after you forget
  someone.
- `bounda.as("stripe")` acts as whoever you name without asking `actor`, for a webhook.
- In a script or a seed, outside a request, use `boot()` from `@bounda-dev/core/node`.

## Serve several tenants

Give each tenant its own database, with a configuration that is a function of the tenant, and name
the tenant of each request:

```ts
// bounda.config.ts
export default defineConfig(({ tenant }) => ({
  storage: postgresql({ url: process.env.DATABASE_URL!, schema: tenant }),
}));
```

```ts
// lib/bounda.ts
export const bounda = createBounda({
  actor: async () => (await auth())?.user?.id,
  tenant: async () => (await requireSession()).workspace,
});
```

- **One configuration for every tenant is refused**: each call rejects with a `ConfigurationError`,
  since they would all share a database. An app of a single tenant leaves `tenant` out and names it in
  `BOUNDA_TENANT`.
- **Read the tenant from the session**, or check there that the user belongs to it. A header, the
  host or a part of the address is the caller's to write: taken as it comes, anyone reads any
  tenant's data, or creates databases by asking for them.
- **When the address names the workspace**, as in `/[workspace]/orders`, `tenant` does not receive the
  route's `params`. Have `proxy.ts` write the workspace in a request header, over whatever the caller
  sent, and check in `tenant` that the user belongs to it.
- `tenant` is asked once per page rendered, and once per call in a Server Action or a route handler,
  for `bounda.as(…)` too. If it throws, or gives no name, the request is refused and the
  [host log](https://docs.bounda.dev/personal-data/host-log/) records it.
- A tenant's app starts on its first request, not with the server, so what it had pending when the
  server stopped waits for that. With `BOUNDA_TENANT` set, the server starts that tenant's
  and keeps it.
- At most 100 tenants' apps run at once, and one without a request for 15 minutes stops at the next
  request of any tenant. Its next request starts it again; until then nothing runs for it, a
  scheduled command included. `tenantApps: { max, idleMs }` changes both.
- A `force-static` page is stored by its address, and `tenant` sees no cookies or headers there: let
  it throw rather than fall back to a tenant, whose data every other would see.

## Hand out personal data

`personalDataExportResponse` answers a route handler with everything Bounda holds
[about a person](https://docs.bounda.dev/personal-data/exporting/), as a JSON file to save:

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

`tenantExportResponse` hands
[a whole tenant](https://docs.bounda.dev/personal-data/handing-back-a-tenant/) back, as JSON Lines.
Freeze it first, and guard the route as your most sensitive one, since the file holds every person's
data:

```ts
// app/admin/export/route.ts
import { tenantExportResponse } from "@bounda-dev/nextjs/server";
import { bounda } from "@/lib/bounda";
import { requireOperator } from "@/lib/session";

export const GET = async () => {
  const operator = await requireOperator();
  return tenantExportResponse(bounda.as(operator.id), operator.workspace);
};
```

- **Link to it with `<a>`**, not with `<Link>`, which asks for the route as soon as the link is on
  screen: an export nobody wanted, and one more in the
  [access log](https://docs.bounda.dev/personal-data/access-log/).
- **Never give the route `dynamic = "force-static"`**: Next.js would store the file and serve that
  copy.
- Both stream what they read, however much it is, and no cache keeps the response. With
  [several tenants](#serve-several-tenants), the tenant's app stays up until the download ends.
- What is refused, as an empty id or a tenant that is not frozen, rejects before there is a response:
  catch it there to answer something other than a 500.
- A failure halfway, as when the person is forgotten meanwhile, breaks the download off. What was
  saved is not a whole file, and `readTenantExport` refuses a tenant's.
- The last argument adds to the response, as another file name in `headers`. A person's also takes
  `laws`, which a project under two laws or more has to name.
- What may quote someone else reads `null` in a person's file.
  [`includeWithheld`](https://docs.bounda.dev/personal-data/exporting/#someone-elses-data) opens it:
  for a route where you review an export, never for the person's own download.

## Show what went wrong

`failure(error)` turns what a command is expected to throw into what the form shows, and rethrows
anything else, what `redirect()` throws included:

| | |
|---|---|
| `message` | What was refused, in every case |
| `errors` | The messages of each field that did not validate, by its path joined with dots, as in `address.city`. Under `""`, those of the payload as a whole |
| `rejected` | The code of the command's [rejection](https://docs.bounda.dev/guides/commands/) |

## What reaches the logs

Next.js logs the message and the stack of every error in production too, and hands both to your error
tracker. A message can quote personal data, which a forgetting does not reach there. So an error
nobody expected leaves `bounda` with its class, its `code` and the lines where it happened, and
without its message, its `cause` or its other fields.

- **What a command is refused with** keeps its message, for `failure` to show it, and so does an
  error Bounda words from names and ids alone, such as `ConcurrencyError`. A refusal no action
  catches is logged with it, so word your rejections without personal data.
- **To tell an outcome apart in a page or an action**, reject the command with a code instead of
  throwing a class of your own: outside `next dev` such an error is still an `instanceof` its class,
  but its fields are gone.
- **To see the messages**, set `BOUNDA_ERROR_TEXT=include`, or
  [`runtime.telemetry.errorText: "include"`](https://docs.bounda.dev/reference/observability/#error-text)
  in `bounda.config.ts`. When the app cannot start, only the variable counts.
- **What your own code throws outside Bounda**, in a page, an action, `actor` or `tenant`,
  reaches the logs
  whole: Next.js has no option to stop it.

## Send the same request twice

- **From a script or another service**, send an `Idempotency-Key` header. Each command the request
  dispatches takes a key from it and from its own name, under `bounda.as(…)` too. The retry has to
  send the same payload, so the id of what it creates comes from the caller, not from the route. A
  request that dispatches one command twice passes
  [a key for each](https://docs.bounda.dev/guides/idempotent-commands/#two-dispatches-of-one-command).
- **From a form**, a browser sends no such header. Carry the key in a hidden field, and the id of
  what the form creates with it, and pass the key in the action:

  ```ts
  await bounda.commands.placeOrder(
    { orderId: String(form.get("orderId")), product: String(form.get("product")) },
    { idempotencyKey: String(form.get("idempotencyKey") ?? "") },
  );
  ```

  Make both in the page, after `await connection()` from `next/server`: a prerendered page would give
  every visitor the same ones. Once the user edits the form, it needs
  [a fresh key](https://docs.bounda.dev/guides/idempotent-commands/#from-a-form).

## What runs without a visit

The app starts with the server, so what was pending when it stopped goes on by itself. With
[several tenants](#serve-several-tenants) each starts on its first request. Next.js 16.5
needs nothing for it. Before 16.5, add a file, or the app starts on the first request that uses it:

```ts
// instrumentation.ts, beside app/
export { register } from "@bounda-dev/nextjs/instrumentation";
```

On Vercel no server stays up: [see below](#on-vercel).

## On Vercel

Vercel stops the process between requests. So what a command leaves for later runs right after the
response, and for what is due at a time, such as a scheduled command, a deadline of a process or a
retry, Bounda leaves a message in [Vercel's queues](https://vercel.com/docs/queues) that wakes the
app then, with or without visits. It takes a route and its trigger, and no secret:

```ts
// app/api/bounda/route.ts, or src/app/api/bounda/route.ts
export { POST } from "@bounda-dev/nextjs/vercel";
```

```json
// vercel.json; with src/, the path starts there
{
  "functions": {
    "app/api/bounda/route.ts": {
      "experimentalTriggers": [{ "type": "queue/v2beta", "topic": "bounda" }]
    }
  }
}
```

Use PostgreSQL, whose address and master key go in the project's environment variables. The tables
are created by the first request that uses Bounda.

- **`next build` warns when nothing wakes the app.** It still works, but what is due waits for the
  next visit.
- **Nobody can call the route from outside.** Vercel answers 404 for a route with a trigger, and
  without one the route does, as it does on a server of your own, where it is not needed.
- **It wakes a few seconds late**, between one and five in our tests, and what keeps failing is tried
  again up to a couple of minutes apart. Use a deadline to cancel an unpaid order, not to time a
  second.
- **If Vercel stops the function right after a command commits**, before the message is left, what
  the command left waits for the next request that uses Bounda.
- **After a deployment**, what an earlier one had scheduled runs with the code in production. Each
  asks the production domain which deployment it is. A firewall or a protection that does not let it
  through leaves the work with the earlier code, and the log says so: with Vercel's own protection,
  create its secret for automation. A `proxy.ts` that asks for a session changes none of it. A
  preview wakes itself, and runs what is due in the database it is given.
- **Keep Vercel's system variables exposed**, as they are by default: all of this needs them.
- **If you delete a deployment**, what it was to wake waits for the next request that uses Bounda, of
  the same tenant.
- **The message holds the tenant's name and a time**, and nothing else of yours. Vercel keeps it for
  up to seven days, so do not name a tenant after a person. A wake-up further away goes in steps.
- **After `bounda unfreeze-tenant`**, what the tenant had pending runs within the hour, or with its
  next request.
- The wake-up route keeps up to 100 tenants' apps in a process, whatever `tenantApps` says.
- `runtime.role` is always `web` there. A read model rebuilt with `bounda rebuild`, and anything else
  of the CLI, runs from your computer or your CI.

## What to know

- Under `next dev`, a change to a module of `domain/` or `read/`, to anything they import, to
  `bounda.config.ts` or to a `.env` file starts the app again on the next request that uses it, with
  no restart and no second process. Editing a page does not. With `memory()`, starting again empties
  the store.
- After you delete a module, Next.js reports it missing until the registry is written again, a
  second or two later. While the project breaks a convention, the terminal says which and the app
  goes on as it was.
- With `domain/` and `read/` at the root, a type elsewhere that shapes a state, as one in `lib/`,
  does not regenerate when it changes: save a module of `domain/` too.
- A module imported by a path computed as it runs, `import(name)`, keeps Bounda from telling what
  changed: the app then starts again each time Next.js compiles a route.
- `next dev` always shows errors whole. What Bounda hides elsewhere is in
  [What reaches the logs](#what-reaches-the-logs).
- Next.js ends the process once its requests are done. Background work it cuts short runs again at
  the next start, as [after a crash](https://docs.bounda.dev/concepts/delivery-guarantees/).

## The types, outside Next.js

To check types before a build, as in CI, generate them first: `bounda generate --app-dir .`, or
`--app-dir src`.

## License

Apache-2.0
