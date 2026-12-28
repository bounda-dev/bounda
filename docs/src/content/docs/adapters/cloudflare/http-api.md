---
title: The HTTP API on Cloudflare
description: Serve an app as JSON with createWorker, or write a Worker of your own on the same client, and say who makes each request.
---

`createWorker` serves an app's commands and queries as JSON. It is a starting point, with **no
authentication** and no operator endpoint. An app with users
[writes its own Worker](#a-worker-of-your-own) on `connect`, the client underneath.

```ts
// src/worker.ts
export default createWorker({
  config,
  registry,
  tenantOf: (request) => request.headers.get("x-bounda-tenant") ?? "default",
});
```

| Request | Answer |
| --- | --- |
| `POST /commands/<name>` with the payload as the body | The dispatch result, once the read models reflect it |
| `POST /queries/<name>` with the payload as the body | The query's result |

```bash
curl -X POST localhost:8787/queries/listOrders \
  -H 'content-type: application/json' -H 'x-bounda-tenant: acme' \
  -d '{"customerId":"ada"}'
```

Two parameters go in the URL of a command:

- `?delay=10m` schedules it.
- `?correlationId=<id>` gives it a
  [correlation id](/concepts/ids-causation-and-correlation/).

It reaches the objects through the binding `cloudflare()` names, `STORE` unless `cloudflare({ binding })`
says otherwise, and in its [jurisdiction](/adapters/cloudflare/data-location/).

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `config` | | The app's configuration |
| `tenantOf` | | Which [tenant](/adapters/cloudflare/#one-object-per-tenant) a request is for, as a function of the request |
| `actorOf` | nobody | [Who makes the request](#who-makes-a-request) |
| `registry` | | The registry its objects run, whose `bounda.audit.ts` receives [what the Worker refuses](#what-is-recorded) |
| `consistency` | `"read-your-writes"` | `"eventual"` answers a command once its events are stored |
| `maxPayloadBytes` | `DEFAULT_MAX_PAYLOAD_BYTES`, one mebibyte | The largest body it takes |
| `logger` | `workersLogger` | Where it [logs](/adapters/cloudflare/#logs) |

`tenantOf` and `actorOf` run before the body is read, and must leave it unread.

## When it refuses

A refusal comes back as `{ "error": { "code", "message" } }`, with the status in
[errors over HTTP](/reference/errors/#over-http). Some come from the Worker itself:

| The request | Status |
| --- | --- |
| Its path names no route | 404 |
| Its method is not `POST` | 405, with no body |
| Its body is over `maxPayloadBytes`: refused before it is read when it declares its length, else as soon as it passes the limit | 413 |
| Its body is not JSON | 400 |
| `tenantOf` names no tenant, or `actorOf` an actor `as` refuses | 500 |
| `tenantOf` or `actorOf` throws | 500, or the status of the error's `code` when it is one of [the table](/reference/errors/#over-http)'s |

Any other error is a 500 too. Its message goes to the logs, not to the caller, under the rule of
[error text](/reference/observability/#error-text).

### What is recorded

Each request the table lists is recorded in the
[host log](/personal-data/host-log/) before the answer goes out.

- **Where it goes.** To `onHostRejection` in the `bounda.audit.ts` of the `registry` it takes, and to its
  `logger` without one.
- **What it names.** `commands/<name>` or `queries/<name>`, never the path, and the tenant and the actor
  once they are known. That is why both are asked for before the body is read.
- **What an object refuses, the object records.** The Worker does not record it again. Those are a command
  or query it does not know, an actor `as` refuses over RPC, and a call its forgotten or frozen tenant
  refuses.
- **A Worker without the object's binding** answers every command and query with a 500, which is logged and
  not recorded.

## A Worker of your own

An app with users writes its own `fetch`, with its own authentication, and talks to a store with
`connect`. [Serving requests](/guides/serving-requests/) says what such a host does for each request.
`tenantStub` reaches the tenant's object as `createWorker` does, through the binding and in the
jurisdiction the configuration names:

```ts
import { connect, tenantStub } from "@bounda-dev/cloudflare";
import config from "../bounda.config.ts";

export default {
  async fetch(request, env) {
    const tenant = await tenantOfUser(request); // your authentication
    const store = connect(tenantStub({ config, env, tenant }));
    await store.commands.placeOrder({ orderId, customerId, total });
    return Response.json(await store.queries.listOrders({ customerId }));
  },
} satisfies ExportedHandler<Env>;
```

Commands resolve once the read models reflect them. For a request that reads nothing after the command,
`connect(stub, { consistency: "eventual" })` resolves them once their events are stored.

### What the client has

`connect(stub)` gives a `BoundaClient`, the type `@bounda-dev/core` gives to what a request sees of an app
wherever it runs. Its `commands` and `queries` are those of `app.commands` and `app.queries`, typed from
your modules. Behind your own authentication, it also has what `createWorker` leaves out:

| For | Calls |
| --- | --- |
| A person's data | `forget`, `exportPersonalData`, `streamPersonalData`, `recipientsOf`, `restrict`, `unrestrict`, `redact` |
| The tenant | `freezeTenant`, `unfreezeTenant`, `exportTenant`, `forgetTenant`, `rotateTenantKey`, `retireTenantKeys` |
| The laws the tenant is under | `getLaws` |
| The personal data declaration | `personalDataChanges`, `previewPersonalDataChanges`, `acceptPersonalDataChanges` |
| Operating the store | `status()`, `getLag()`, `events`, `deadLetters`, `subscriberFailures`, `rebuildReadModel` |
| Acting as someone | [`as`](#who-makes-a-request) |

`createWorker` leaves [forgetting](/personal-data/) and restricting out on purpose: anyone could call
them, and a forgetting cannot be undone.

### Errors

A refusal comes back as an `Error` with the same `name`, `message`, `code` and, for validation, `issues`.
Check `error.code`, not `instanceof`.

This holds whatever the Worker's compatibility date. RPC drops an error's own properties on older dates,
so the object answers refusals as data and `connect` throws them again.

### Cancelling a command

A command's `signal` only counts before the call leaves the Worker. RPC cannot carry it into the object,
where the command runs to the end, bounded by `runtime.commands.timeout`.

### Large exports

`streamPersonalData` and `exportTenant` cross RPC as a stream of the export's parts, one JSON per line. The
object reads a page at a time as the Worker reads them, and stops when the Worker stops. So a person's long
history, or a whole tenant, never has to fit in one RPC answer.

### Status and samples

The CLI runs where Node can open the store, so for a Durable Object three commands have a counterpart you
call from the Worker, from an admin route, say:

| Command | On Cloudflare |
| --- | --- |
| `bounda status` | `status()` on the client |
| `bounda samples capture` | `captureStoredSamples(stub)` ([guarding what the store holds](/guides/guarding-the-store/#on-cloudflare)) |
| `bounda reproduce <id>` | `captureReproduction(stub, id)` ([reproducing a failure](/guides/reproducing-a-failure/#on-cloudflare)) |

`status()` does not fail when the object cannot read a part of it. That part comes back marked
`{ unreadable: true }`, as on any host ([observability](/reference/observability/)). Check
`unreadableParts(status)` before you answer it as complete.

## Who makes a request

Every event can say who acted: the `actor` in its metadata
([who acts](/concepts/ids-causation-and-correlation/#who-acts)).

**In a Worker of your own**, `connect(stub).as(userId)` gives the same client acting as that id. The id
crosses RPC with the call, and the object acts as it: the commands record it on their events, and `forget`,
`restrict` and `unrestrict` on theirs.

```ts
const store = connect(tenantStub({ config, env, tenant })).as(user.id);
await store.commands.placeOrder({ orderId, customerId, total });
```

**In `createWorker`**, `actorOf` names who makes a request, or `undefined` for nobody. Its commands and
queries then act as that id.

```ts
export default createWorker({
  config,
  registry,
  tenantOf: (request) => request.headers.get("x-bounda-tenant") ?? "default",
  actorOf: async (request) => (await verifiedUser(request))?.id, // your authentication
});
```

- **The Worker trusts what `actorOf` returns.** Name the user the request proves it is, never a header
  anyone can send.
- **The actor is an id**, never a name or an email, since events keep it in the clear.
- **It is a string of 1 to 255 characters.** `as` throws `ValidationError` for anything else, and the object
  refuses one that reaches it over RPC with the same error.

An `actorOf` that names an actor `as` refuses answers a 500. One that throws answers a 500 too, or the
status of the error's `code` ([when it refuses](#when-it-refuses)). Both are recorded in the
[host log](/personal-data/host-log/) without the actor:

| `actorOf` | Recorded as |
| --- | --- |
| Names an actor `as` refuses. It is the Worker's mistake, not the caller's, and the log says so without the value | `actor-invalid` |
| Throws, as one does for a request it cannot authenticate | `actor-unresolved` |
