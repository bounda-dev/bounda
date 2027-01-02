---
title: The host log
description: A record of every request refused before it reached the app's data, and why.
---

The host log records each request that was refused before the app served it: a path with no route, a
body that is not JSON, a user without a session, a tenant that was forgotten. You need it to see who was
turned away, and on what grounds.

The [host](/guides/serving-requests/) is the code in front of the app. It refuses some requests itself,
and the app refuses others for the state of their tenant.

The log is the companion of the [access log](/personal-data/access-log/), which sees only the calls that
reach an operation reading personal data. Without any setup, each refusal goes to the host's logger at
`info`, with the message `request refused` and the record as its fields.

## What is recorded

One record per refusal:

| `reason` | Refused by | When |
| --- | --- | --- |
| `no-route` | The Worker of `createWorker` | The path names no route it serves |
| `method-not-allowed` | The Worker | The route takes `POST` |
| `payload-too-large` | The Worker | The body is over `maxPayloadBytes` |
| `invalid-json` | The Worker | The body is not JSON |
| `tenant-unresolved` | A host that takes a tenant function | The tenant function threw, or named no store |
| `actor-unresolved` | A host that takes an actor function | The actor function threw, as one does that refuses a request without a session or redirects it to sign in |
| `actor-invalid` | A host that takes an actor function, and the Durable Object | [`as`](/concepts/ids-causation-and-correlation/#who-acts) refused what the actor function named |
| `unknown-command`, `unknown-query` | The Durable Object | No command or query has that name |
| `tenant-forgotten` | The app, on every host | The tenant was [forgotten](/personal-data/forgetting-a-tenant/) |
| `tenant-frozen` | The app, on every host | The tenant is [frozen](/personal-data/freezing-a-tenant/), and the call writes |

The Worker of `createWorker` takes both functions, and so do the hosts for [React
Router](/guides/react-router/) and [Next.js](/guides/nextjs/). [A host of your own](#a-host-of-your-own) records what it refuses with
the same reasons.

What the log does not see is in [Limitations](/reference/limitations/#the-host-log).

## What a record says

| Field | What it is |
| --- | --- |
| `at` | When, on the clock of whoever refused it |
| `tenant` | The store the request was for; `null` when it was refused before its tenant was known |
| `reason` | Why, as in the table above |
| `target` | [What it asked for](#the-target) |
| `actor` | Who made it, as the access log names them; `null` in the cases [below](#when-the-actor-is-missing) |

A record holds ids and names alone. It never holds the path, the body, a header or the error's message.

### The target

| Refused by | `target` |
| --- | --- |
| The Worker | `commands/<name>` or `queries/<name>`; `null` for a path that names no route |
| The Durable Object | `commands.<name>` or `queries.<name>`; `null` when it refuses the actor |
| The app | The client's operation: `exportPersonalData`, `deadLetters.list`, `commands.<name>` or `queries.<name>` |
| The host for React Router | The route's pattern, such as `/orders/:orderId`, never the path |
| The host for Next.js | The client's operation, such as `commands.placeOrder` |

### When the actor is missing

`actor` is `null` for:

- a request nobody is named for;
- one refused before its actor was known;
- one whose actor was refused. What `as` refuses may be what must not be kept, such as an email.

## Where the records go

To send them somewhere else, export `onHostRejection` from `bounda.audit.ts`, beside
`onPersonalDataAccess`. The app refuses to start without both:

```ts
// bounda.audit.ts
import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = async ({ access, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(access) });
};

export const onHostRejection: Audit.OnHostRejection = async ({ rejection, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(rejection) });
};
```

It receives the record as `rejection`, with the host's `env` and `logger`. Every host reaches it through
the registry:

| Who refuses | Where the registry comes from |
| --- | --- |
| The app, under `boot()`, `createApp` and the Durable Object | It is the app's own |
| The Worker | The `registry` that [`createWorker`](/adapters/cloudflare/http-api/) takes. A project from `create-bounda` passes it |
| A host of your own | The `registry` you give [`hostLogOf`](#a-host-of-your-own) |
| The host for React Router | Its [`bounda()` Vite plugin](/guides/react-router/), or the `registry` its `createBounda` takes |

A test app never calls the module. Its records go to its `logger`, or to the `onHostRejection` the test
passes to `createTestApp`.

The log is never sampled, and the runtime keeps nothing of it. How long the records are kept, and when
they go, is for the sink to decide. They name tenants and actors by id. [Handing a tenant
back](/personal-data/handing-back-a-tenant/) and [forgetting it](/personal-data/forgetting-a-tenant/)
leave them where they went, as they do the access log's.

## When the sink is down

The refusal waits for the record. When `onHostRejection` throws, the request fails with that error
instead of the refusal. So a sink that is down shows as failed requests, never as a refusal that left no
trace.

## A host of your own

`hostLogOf` gives [a host you write](/guides/serving-requests/) the same log. Here, a Node server
refuses a request without a session:

```ts
// src/server.ts
import { hostLogOf } from "@bounda-dev/core";
import { registry } from "../.bounda/registry.ts";

const recordRefusal = hostLogOf({ registry, env: process.env, logger: console });

// In the server's handler, before it answers:
if (session === null) {
  await recordRefusal({
    tenant: null,
    reason: "actor-unresolved",
    target: "/orders",
    actor: null,
  });
  return answer(401, { error: "Sign in first" });
}
```

- It takes the record without its `at`, which it adds from the system's clock, or from the `clock` you
  pass.
- Without a `registry`, or with one that has no `bounda.audit.ts`, the records go to `logger` at `info`.
- It throws a `ConfigurationError` when `bounda.audit.ts` does not export `onHostRejection`.
- Wait for it before you answer. It rejects with what `onHostRejection` throws.
