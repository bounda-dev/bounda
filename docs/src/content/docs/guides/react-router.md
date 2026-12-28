---
title: Bounda with React Router
description: Boot the app once from a middleware, dispatch commands from actions and read queries from loaders.
---

`@bounda-dev/react-router` is Bounda's integration for React Router 8 in framework mode, on Node or
[on Cloudflare](/guides/react-router-hosting/#on-cloudflare). It does for you what [any host
does](/guides/serving-requests/): its middleware boots the app on the first request and puts it in the
router context of every one, where loaders and actions read it with `context.get(bounda)`.

The quickest start is a new project:

```bash
npm create bounda@latest my-app -- --framework react-router
```

This page is about the routes. How the app runs, its logs, several tenants, Cloudflare and the options
are in [hosting it](/guides/react-router-hosting/).

## Set it up

To add Bounda to an existing React Router app:

```bash
npm install @bounda-dev/core @bounda-dev/react-router @bounda-dev/sqlite
npm install -D @bounda-dev/cli
```

Add the plugin:

```ts
// vite.config.ts
import { bounda } from "@bounda-dev/react-router/vite";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

export default defineConfig({ plugins: [bounda(), reactRouter()] });
```

Mount the middleware in the root route:

```tsx
// app/root.tsx
import { boundaMiddleware } from "@bounda-dev/react-router/app";
import type { Route } from "./+types/root";

export const middleware: Route.MiddlewareFunction[] = [boundaMiddleware()];
```

Then export Bounda's `handleError` from `app/entry.server.tsx`, so that [logged
errors](/guides/react-router-hosting/#logging-errors) do not quote personal data.

Bounda's modules live in the same `app/` directory as your routes: `app/domain` and `app/read` next to
`app/routes`, `app/root.tsx` and `app/routes.ts`. The generator looks only at those two directories
there.

### What the plugin does

- It runs `bounda generate` when the dev server or the build starts, and after every change under
  `app/domain` and `app/read` or to `bounda.personal-data.ts` and `bounda.audit.ts`. You keep no
  generator running on the side.
- It serves `@bounda-dev/react-router/app`, wired to the generated registry and typed for your project
  through `.bounda/register.d.ts`: the `bounda` context, `boundaMiddleware`, `dispose`, `failure`,
  `handleError`, `personalDataExportResponse` and `tenantExportResponse`.

### What the middleware takes

What only your app knows about a request:

- [`actor`](#who-makes-a-request), who makes it;
- [`tenant`](/guides/react-router-hosting/#tenants), the tenant it reaches, for a project that serves
  several.

React Router keeps `middleware` out of the client bundle, along with what only it imports, so both
functions can read server-only modules such as your sessions.

Call `boundaMiddleware()`. Mounting `boundaMiddleware` itself does not type-check, and fails the first
request with a `ConfigurationError` that says so.

## Actions dispatch, loaders query

```tsx
// app/routes/register.tsx
import { bounda, failure } from "@bounda-dev/react-router/app";
import { redirect } from "react-router";
import type { Route } from "./+types/register";

export const action = async ({ request, context }: Route.ActionArgs) => {
  const form = await request.formData();
  const userId = crypto.randomUUID();
  try {
    await context.get(bounda).commands.registerUser({
      userId,
      email: String(form.get("email") ?? ""),
      name: String(form.get("name") ?? ""),
    });
  } catch (error) {
    return failure(error);
  }
  return redirect(`/users/${userId}`);
};
```

```tsx
// app/routes/user.tsx
import { bounda } from "@bounda-dev/react-router/app";
import { data } from "react-router";
import type { Route } from "./+types/user";

export const loader = async ({ params, context }: Route.LoaderArgs) => {
  const user = await context.get(bounda).queries.getUserDetails({ userId: params.userId });
  if (user === null) throw data("User not found", { status: 404 });
  return user;
};
```

`commands` and `queries` are typed from the generated registry. Payloads, options and results are
checked in the route module, and `loaderData` in the component carries the query's result type.

The context holds a `BoundaClient`, the same on Node and on Cloudflare. Besides `commands` and
`queries` it has `getLag()`, [`events`](/guides/reading-the-stream/), `deadLetters` and
`rebuildReadModel`.

## Errors from the domain

Return `failure(error)` from the action's `catch`, as above, and the form gets what a command is
expected to throw as `actionData`, `{ error, issues }`:

| Thrown | `code` | Status | When |
|---|---|---|---|
| `ValidationError` | `VALIDATION_FAILED` | 400 | The payload does not match its schema. Each of `issues` has the `path` of the field and its `message` |
| `DomainError` | `DOMAIN_ERROR` | 409 | The handler rejected the command. `rejected` holds the code it declares |
| `ProcessingRestrictedError` | `PROCESSING_RESTRICTED` | 409 | The command touches data a [restriction](/personal-data/restricting/) covers |
| `IdempotencyKeyConflictError` | `IDEMPOTENCY_KEY_CONFLICT` | 422 | The request's `Idempotency-Key` came back with another payload or [actor](/concepts/ids-causation-and-correlation/#who-acts) |
| `IdempotentAnswerErasedError` | `IDEMPOTENT_ANSWER_ERASED` | 410 | The request's `Idempotency-Key` names a command whose answer was [erased with a person's data](/personal-data/forgetting/#remembered-answers) |
| `TenantForgottenError` | `TENANT_FORGOTTEN` | 410 | The request's tenant was [forgotten](/personal-data/forgetting-a-tenant/) |
| `TenantFrozenError` | `TENANT_FROZEN` | 423 | The request's tenant is [frozen](/personal-data/freezing-a-tenant/). The same request passes once the freeze is lifted |
| `SchemaAheadError` | `SCHEMA_AHEAD` | 503 | The command met an event that [newer code wrote](/reference/errors/#schema_ahead). The same request passes on an instance that runs that code |
| `RestoreUnreconciledError` | `RESTORE_UNRECONCILED` | 503 | The database [was restored](/guides/after-a-restore/#commands-and-pending-work) while the forget ledger cannot be read. The same request passes once it can |

- `issues` is empty for every one but `ValidationError`.
- `failure` goes by the error's `code`, so it answers the same for a refusal a Durable Object sends
  back on Cloudflare, which arrives as a plain error.
- Anything else is rethrown, and reaches the route's `ErrorBoundary`.
- `Failure`, the shape of that data, is exported from `@bounda-dev/react-router`.

## Who makes a request

Every event can say who acted, in its metadata's `actor`: an id the host names for the request ([who
acts](/concepts/ids-causation-and-correlation/#who-acts)). The middleware takes it as its `actor`
option. With React Router's sessions, it reads the signed-in user:

```tsx
// app/root.tsx
import { boundaMiddleware } from "@bounda-dev/react-router/app";
import type { Route } from "./+types/root";
import { getSession } from "./sessions.server";

export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({
    actor: async ({ request }) => {
      const session = await getSession(request.headers.get("Cookie"));
      return session.get("userId");
    },
  }),
];
```

It is a function of what a middleware receives: the `request`, the route's `params` and the `context`.
`ActorFunction` from `@bounda-dev/react-router` types it when it lives in a module of its own.

The middleware calls it once per request, before the loaders and actions run, and the client in
`context.get(bounda)` already acts as the id it returns. Every command an action dispatches carries it,
and so does every event, those written by the policies and processes it starts included.

- **Return an id, never a name or an email.** Events keep it in the clear and are never deleted.
- **Nobody is `undefined`**, such as a visitor who is not signed in. Without an `actor`, every request
  acts as nobody.
- **An earlier middleware put the user in the context.** Read it from there,
  `({ context }) => context.get(userContext)?.id`, and mount `boundaMiddleware` after it.
- **An action acts for someone else.** Bind the client again, as
  `context.get(bounda).as("billing-service")`. It keeps the request's idempotency key and reads its own
  writes as the context's client does.
- **On Cloudflare** the actor goes over RPC with every call, and the Durable Object acts as it.

The [onboarding example](/examples/onboarding/) reads a development sign-in, a cookie that holds
whatever id you type, so its pages show who registered and who activated each user. It is no
authentication: it stands where a real session goes.

### A request it refuses

| The `actor` | What happens | Recorded as |
|---|---|---|
| Is no function | The middleware fails as it is made, saying so | |
| Names anything but a string of 1 to 255 characters | The request fails | `actor-invalid` |
| Throws, as one that throws `redirect("/sign-in")` for a visitor it will not serve | The request gets what it threw | `actor-unresolved` |

The last two go to the [host log](/personal-data/host-log/) under the route's
pattern, without the actor. On Node the record names the request's tenant. On Cloudflare it names none,
since the tenant is asked for after the actor.

## Reading what you just wrote

Projections update read models in the background, so a page reached right after a command could be
rendered before the read model has the row. By default the app in the context reads its own writes: a
command resolves once the read models that project its events have reached them, and the redirect lands
on a page that already shows them.

- `forget`, `restrict`, `unrestrict` and `redact` wait in the same way.
- The wait is bounded. What it waits for is in [reading your own
  writes](/guides/deployment/#reading-your-own-writes).
- Policies, processes and scheduled commands still run in the background.

When a separate worker owns the projections and the pages tolerate the delay, turn it off:

```ts
bounda({ consistency: "eventual" });
```

The app is then served as booted, and reads may lag behind writes. On Cloudflare a command answers once
its events are stored, and the Durable Object's alarm projects them right after.

## Retrying a request safely

A request that times out on the way back, or a form submitted twice, dispatches its command twice. An
[idempotency key](/guides/idempotent-commands/) makes the second arrival answer what the first did, its
rejection included, without running the command again.

`@bounda-dev/react-router/form` has both halves of the form's field. `createIdempotencyKey()` makes a
key in the loader, so the page hydrates with the one it was rendered with, and `<IdempotencyKeyField>`
renders it:

```tsx
// app/routes/activate.tsx
import { bounda, failure } from "@bounda-dev/react-router/app";
import { createIdempotencyKey, IdempotencyKeyField } from "@bounda-dev/react-router/form";
import { Form, redirect } from "react-router";
import type { Route } from "./+types/activate";

export const loader = () => ({ idempotencyKey: createIdempotencyKey() });

export const action = async ({ request, context }: Route.ActionArgs) => {
  const form = await request.formData();
  const userId = String(form.get("userId"));
  try {
    // Keyed with the form's idempotencyKey field.
    await context.get(bounda).commands.activateUser({ userId });
  } catch (error) {
    return failure(error);
  }
  return redirect(`/users/${userId}`);
};

export default function Activate({ loaderData }: Route.ComponentProps) {
  return (
    <Form method="post">
      <IdempotencyKeyField value={loaderData.idempotencyKey} />
      <input name="userId" required />
      <button type="submit">Activate</button>
    </Form>
  );
}
```

The action has nothing to add: `boundaMiddleware` reads the key and gives every command the request
dispatches an `idempotencyKey` of its own, `idempotencyKeyFor(key, commandName)`. So an action that
dispatches two commands needs nothing either. It works the same on Node and on Cloudflare.

### Where the key comes from

1. The request's `Idempotency-Key` header, which wins when a request has both.
2. The `idempotencyKey` field of the form it posts, urlencoded or multipart.

- The middleware never makes a key up: a request with neither dispatches as before.
- An empty key is refused like any other.
- `failure()` answers a [conflict](#errors-from-the-domain) with a 422.

### Uploads

Key them with the header. The middleware reads the form from a copy of the request, so the action still
reads it with `request.formData()`, and a multipart one is parsed twice, files included. A form that
declares a length over a mebibyte is not read for its key.

### A form the user edits

Once the user edits the form, the field takes a fresh key, so a form corrected after a rejection is a
new request and not a conflict. React Router does not run the loader again after an action that answers
4xx, which would otherwise leave the old key in place. A new key from the loader, after a successful
submit, replaces it too.

### A payload the page makes up

A payload that comes from the page and not from the user, such as the id of what the form creates,
belongs in the loader as well, so that a retry sends the same one:

```ts
export const loader = () => ({ userId: crypto.randomUUID(), idempotencyKey: createIdempotencyKey() });
```

### The same command twice in one action

The two share one key. Pass `idempotencyKey` yourself, which wins over the request's: see [two
dispatches of one command](/guides/idempotent-commands/#two-dispatches-of-one-command).

## Exporting a person's data

A loader answers a person's [export](/personal-data/exporting/) as a file to save with
`personalDataExportResponse`. It streams the export as it is read, however long their history, on Node
and on Cloudflare alike:

```ts
// app/routes/privacy.export.$personId.ts
import { bounda, personalDataExportResponse } from "@bounda-dev/react-router/app";
import type { Route } from "./+types/privacy.export.$personId";

export const loader = async ({ params, context }: Route.LoaderArgs) =>
  personalDataExportResponse(context.get(bounda).as("dpo"), params.personId);
```

The response is the JSON document of `personalDataExportJson`, with these headers:

| Header | Value |
|---|---|
| `content-disposition` | `attachment; filename="personal-data.json"`, which names no person |
| `cache-control` | `no-store`, so no cache between keeps a copy |

A third argument, a `ResponseInit`, adds to the response, its headers over these. Its
`includeWithheld` opens what [article 15(4)](/personal-data/exporting/#someone-elses-data) holds back:
for a route the controller reviews an export on, never for the person's own download. Its `laws`
are the [laws the export is asked under](/personal-data/exporting/#the-laws-it-is-asked-under), which
an app under two laws or more has to name: there the third argument is required.

| What can happen | What the browser gets |
|---|---|
| A refusal, such as an empty id or a forgotten tenant | It rejects before the response is made, for `failure` or the route's `ErrorBoundary` |
| The person is forgotten, restricted or redacted while it is read | A `ConcurrencyError` cuts the body short. What the browser saved is not valid JSON, and a new request exports the person as they are then |
| The browser goes away | The body is cancelled, which stops the export where it was. The [access log](/personal-data/access-log/) records it as `cancelled` |

## Handing a tenant back

A loader answers a whole [tenant's export](/personal-data/handing-back-a-tenant/), for its controller to
take its data back at the end of the service, with `tenantExportResponse`. [Freeze the
tenant](/personal-data/freezing-a-tenant/) first. It streams the JSON Lines of `tenantExportJsonLines`
as they are read, on Node and on Cloudflare alike:

```ts
// app/routes/admin.tenant-export.ts
import { bounda, tenantExportResponse } from "@bounda-dev/react-router/app";
import type { Route } from "./+types/admin.tenant-export";

export const loader = async ({ context }: Route.LoaderArgs) =>
  tenantExportResponse(context.get(bounda).as("operator-7"), "acme");
```

It holds every person's data: guard the route as your most sensitive one.

| Header | Value |
|---|---|
| `content-type` | `application/jsonl; charset=utf-8` |
| `content-disposition` | `attachment; filename="tenant-export.jsonl"` |
| `cache-control` | `no-store` |

- A third argument, a `ResponseInit`, adds to the response, its headers over these.
- A refusal, such as another tenant's name, a forgotten tenant or one that is not frozen, rejects before
  the response is made.
- A later failure cuts the body short of its `end` line: a `ConcurrencyError` when the stream moved
  while it was read, or a freeze lifted meanwhile. `readTenantExport` and `bounda check-tenant-export`
  refuse a file without that line.

## When the client goes away

A command keeps going when the browser closes the tab. The request has already arrived, and stopping it
halfway would leave the user not knowing whether it happened. Its handler is still bounded by
`runtime.commands.timeout` ([retries and timeouts](/guides/reacting-to-events/#retries-and-timeouts)).

When an action should give up with its request, pass the request's signal:

```ts
await context.get(bounda).commands.registerUser(payload, { signal: request.signal });
```

- The command can be withdrawn until its events start being stored. The dispatch then rejects with the
  signal's reason.
- The option takes any signal, such as `AbortSignal.timeout(2_000)` for one action that must answer
  sooner than the app's limit.
- On Cloudflare it counts only before the call leaves the Worker. RPC cannot carry it into the Durable
  Object, where the command runs to the end.
