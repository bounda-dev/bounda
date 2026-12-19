---
title: Cloudflare
description: A Bounda store in a Durable Object, one per tenant, with no server and no background process.
---

`@bounda-dev/cloudflare` runs a Bounda app on Cloudflare: a Worker in front and a
[Durable Object](https://developers.cloudflare.com/durable-objects/) per tenant, each holding its
events, its read models and its scheduled work in its own SQLite. There is nothing else to deploy or
to keep running.

```bash
npm create bounda@latest my-app -- --runtime cloudflare
```

Three more pages cover the rest:

| Page | Read it |
| --- | --- |
| [Keys and the forget ledger](/adapters/cloudflare/keys/) | when the app keeps personal data |
| [Data location](/adapters/cloudflare/data-location/) | before the first deploy: an object never moves |
| [The HTTP API](/adapters/cloudflare/http-api/) | to call the app, or to write a Worker of your own |

## Setting it up

The command above creates the order app of [Getting started](/getting-started/), ready to run:

- `npm run dev` starts `wrangler dev` on http://localhost:8787.
- `npm run deploy` deploys to your account. Set the
  [master key](/adapters/cloudflare/keys/#the-master-key) before the first deploy.
- `public/index.html`, served as a static asset, is a page that places orders and lists them through
  the API.

You can also deploy the same project to your account without cloning anything:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/bounda-dev/bounda-cloudflare-template)

The button forks
[bounda-cloudflare-template](https://github.com/bounda-dev/bounda-cloudflare-template) into your
GitHub account, creates the Durable Object and deploys it. Every push to the fork deploys again.

### The files

An app needs three files to run on Cloudflare. This is all of them for an app without personal data:

```ts
// bounda.config.ts
import { cloudflare } from "@bounda-dev/cloudflare";
import { defineConfig } from "@bounda-dev/core/config";

export default defineConfig({ storage: cloudflare({ jurisdiction: "eu" }) });
```

```ts
// src/worker.ts
import { createBoundaObject, createWorker } from "@bounda-dev/cloudflare";
import { registry } from "../.bounda/registry.ts";
import config from "../bounda.config.ts";

export class Store extends createBoundaObject({ registry, config }) {}
export default createWorker({
  config,
  registry,
  tenantOf: (request) => request.headers.get("x-bounda-tenant") ?? "default",
});
```

```jsonc
// wrangler.jsonc
{
  "name": "my-app",
  "main": "src/worker.ts",
  "assets": { "directory": "./public" },
  "compatibility_date": "2026-09-21",
  "durable_objects": { "bindings": [{ "name": "STORE", "class_name": "Store" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Store"] }],
  "observability": { "enabled": true },
  "upload_source_maps": true
}
```

- `jurisdiction: "eu"` keeps every object in the EU: see
  [Data location](/adapters/cloudflare/data-location/).
- `Store` extends what `createBoundaObject` returns, so `wrangler types` gives `env.STORE` the
  object's own type, which a test reaches with `runInDurableObject`.
- An app that declares personal data also needs a master key, a tenant key store and a forget ledger.
  The project `create-bounda` writes has them, with a second class, `Keeper`, and its binding: see
  [Tenant keys](/adapters/cloudflare/keys/#tenant-keys).

### Your own routes

`createWorker` is a starting point. To serve your own routes, or put your authentication in front, write the
Worker yourself on `connect`, which gives the same `commands` and `queries`:
[a Worker of your own](/adapters/cloudflare/http-api/#a-worker-of-your-own).

`@bounda-dev/react-router` has a host of its own for Cloudflare
([its page](/guides/react-router-hosting/#on-cloudflare)), and this command starts a project on it:

```bash
npm create bounda@latest my-app -- --runtime cloudflare --framework react-router
```

## How it runs

One Durable Object is one store: the same event store, global stream, subscribers and checkpoints as
on SQLite or PostgreSQL, through the same SQL as the [SQLite adapter](/adapters/sqlite/). What
changes is who does the background work, because a Durable Object has no loop running between
requests:

- **A command** stores its events and brings the read models that project them up to date before it
  answers, so the query that follows already sees them.
- **Policies, processes, scheduled commands and retries** run in the object's **alarm**, right after
  the command answers, in an event of their own. A policy that calls a slow service never slows the
  command down.

To answer as soon as the events are stored, pass `consistency: "eventual"` to `connect` or
`createWorker`. The alarm then projects them right after
([the host decides read-your-writes](/concepts/read-your-writes/)).

### When the alarm runs

The object arms its own alarm, for whichever of these comes first:

| What is pending | The alarm runs |
| --- | --- |
| Work is left, or new events arrived that a subscriber handles | at once |
| A retry back-off is holding events | after a retry interval |
| A scheduled command or a process timeout | when the next one is due |
| Nothing | never: none is armed |

- **The alarm never throws.** Cloudflare retries a failing alarm six times and then drops it. The
  object catches every failure, logs it and arms itself again.
- **One alarm does up to `passesPerAlarm` rounds of work**, an option of `createBoundaObject`, 50 by
  default. Then it yields and wakes itself again.

### An older registry

`createBoundaObject` takes `.bounda/registry.ts` as its `registry`. An object on one that an older
`bounda generate` wrote fails to start, with a `ConfigurationError` that says to run
`bounda generate` ([what boot refuses](/reference/conventions/checks/#a-registry-from-an-older-version)).

### Logs

The object and the Worker log one JSON line per entry, which Workers Logs parses into fields.
`workersLogger` is that logger, and a `logger` option takes another.

A failure is logged by its class and its `code`, without its message
([error text](/reference/observability/#error-text)). `BOUNDA_ERROR_TEXT=include` in the Worker's
`env` adds the message and the stack, for the object and the Worker alike. It is a variable because
the configuration is the same bundle wherever it is deployed:

- Put it in `.dev.vars`, and you see the text under `wrangler dev`. A deployment never reads that file,
  so its logs keep the text out.
- `create-bounda` writes that line in `.dev.vars`. `.dev.vars.example` only mentions it, so Deploy to
  Cloudflare never asks for it.

## One object per tenant

`createWorker` sends each request to the object of the tenant `tenantOf` names. In the project above
that is the `x-bounda-tenant` header, or `default` without it.

- Each tenant is its own object, with its own events, read models and key. Nothing is shared between
  them.
- An empty name reaches no object: the request gets a 500, and the log says so.
- This is also how a Cloudflare app scales. One object handles in the order of a thousand requests a
  second. [How Bounda runs](/concepts/how-it-runs/) explains why the way out is more stores, not a
  split global stream.

## Ports and `env`

A port implementation that exports `create` receives the object's `env`: the Worker's bindings and
variables, typed as `Cloudflare.Env` from what `wrangler types` writes. That is how a queue, a KV
namespace, a service binding or a secret reaches it. `create` runs once per object, when it starts.

```ts
// app/domain/order/infrastructure/notifier/queue.ts
import type { CreateImplementation } from "@bounda-dev/core";
import type { Notifier } from "../../notifier.ts";

export const create: CreateImplementation<Notifier> = ({ env }) => (message) =>
  env.NOTIFICATIONS.send(message);
```

**The tenant.** `create` also receives the object's name as `tenant`, so an implementation can serve
each tenant with [its own account or key](/guides/calling-the-outside-world/#an-account-per-tenant):

- It is the name `idFromName` addressed the object by. `tenantStub` and every host Bounda brings always
  address it by name.
- An object reached through an id without a name, from `newUniqueId` or `idFromString`, receives the id
  instead.

**Choosing an implementation.** `bounda.config.ts` can choose one from the same variables, since `env`
from `cloudflare:workers` is readable when the Worker imports it:

```ts
import { env } from "cloudflare:workers";

export default defineConfig({
  storage: cloudflare(),
  ports: { order: { notifier: env.NOTIFIER === "memory" ? "memory" : "queue" } },
});
```

**In tests.** In a Cloudflare project whose registry has an implementation with `create`, `createApp`
and `createTestApp` require `env` instead of defaulting to `{}`, since an empty object has none of
those bindings.

**Cleaning up.** A Durable Object never stops its app. `[Symbol.asyncDispose]` on what `create` returns
only runs under `createTestApp`, or in an app you stop yourself.

## Testing

The tests run inside `workerd` through
[`@cloudflare/vitest-plugin`](https://developers.cloudflare.com/workers/testing/vitest-integration/),
on the same Vitest as a Node project:

| File | What it runs |
| --- | --- |
| `tests/orders.test.ts` | The domain, on the in-memory adapter with `createTestApp`, as in any Bounda project |
| `tests/api.test.ts` | The API: it sends requests to the Worker with `SELF.fetch` and reaches the real Durable Object and its SQLite |

The adapter's own suite runs every storage contract inside `workerd` too.

### Checking that a person was forgotten

`expectForgotten`, `expectRedacted` and `expectTenantForgotten` take the object itself, inside
`runInDurableObject`. They search its SQLite, the forget ledger its app keeps, its spans, its logs and
those of the `hosts` in front, with nothing passed by hand:

```ts
import { env, runInDurableObject } from "cloudflare:test";
import { connect, tenantStub } from "@bounda-dev/cloudflare";
import { witnessObjects } from "@bounda-dev/cloudflare/testing";
import { expectForgotten } from "@bounda-dev/core/testing";
import config from "../bounda.config.ts";
import worker, { Store } from "../src/worker.ts";

witnessObjects(Store, { hosts: [worker] });

const stub = tenantStub<Store>({ config, env, tenant: "forgets" });
const store = connect(stub);
// ...
await store.forget("ada");
await runInDurableObject(stub, (object) => expectForgotten(object, "ada"));
```

`witnessObjects` gives each object of the class a witness. It records what the object's app seals,
keeps, logs and traces, what the object logs itself, and what the `hosts` log, each object's persons
apart.

- **Call it at the top of the test file**, before any object of the class opens. An object opened before
  has no witness, and the expectations refuse it.
- **An object that opens again** keeps what its witness saw, whether its storage was emptied or it was
  evicted.
- **`hosts`** takes the Worker `createWorker` returns. A Worker with a `fetch` of its own logs through
  `hostLogger(worker, logger)` from `@bounda-dev/cloudflare`, and `witnessObjects` then reaches it the
  same way. With `@bounda-dev/react-router/cloudflare`, pass what its `createBounda` returns.
- **Without a witness**, pass `expectForgotten` the object's storage through `durableObjectAdapter`,
  with the options the configuration gives `cloudflare()`, `tablePrefix` among them, and the values to
  look for.

### Types for the bindings

`wrangler types` writes `worker-configuration.d.ts` from `wrangler.jsonc`, and `tsconfig.json` lists
that file instead of `@cloudflare/workers-types`. The `dev`, `typecheck` and `check` scripts run it for
you, after `bounda generate`.

There is no `prepare` script: the scripts that need the registry run `bounda generate` themselves, and
`npm install --package-lock-only` stays possible without `node_modules`.

## Limits worth knowing

- **One object lives in one region**, inside its [jurisdiction](/adapters/cloudflare/data-location/)
  when the configuration names one. Users far from it pay the latency on every command.
- **A projection must not wait on anything but its read model.** Each batch runs inside the object's
  storage transaction, and while one is open the runtime holds the object's other events back. A
  projection that awaits a `fetch` or a timer can wait forever for an event queued behind it, and the
  object stops. Projections that only use `table` and `client` never hit this. Anything else belongs in
  a policy, on every adapter.

### Rebuilds run in slices

`rebuildReadModel` projects the first `eventsPerRebuildSlice` events, an option of `createBoundaObject`,
5,000 by default. When the global stream is longer, it answers `done: false`, and the object's alarm
runs one slice after another until the rebuilt table takes the live one's place.

- Queries read the live table all the while.
- Each slice is one more request to the object.
- A slice that meets an event only newer code can read pauses the rebuild, which is tried again after the
  dispatcher's poll interval, or a second when that is longer.
- A projection that throws ends the rebuild. The live table stays: fix the projection and call
  `rebuildReadModel` again.
- One case does not read the live table: a read model left behind by a
  [redaction](/personal-data/correcting/), or by personal data sealed for good, while its code was not
  serving. A query of it runs as much of its rebuild as a pass of the alarm does, and is refused with
  [`READ_MODEL_RESTORING`](/reference/errors/#read_model_restoring), a 503, until the alarm finishes it.

### What it costs

Row writes are what runs out first. Cloudflare counts every index a write updates as one more row
written. In the project `create-bounda` scaffolds, a command that places an order writes nine rows:

| Rows | For |
| --- | --- |
| 5 | the event |
| 3 | the read model's row: the row, its primary key and its one `.index()` |
| 1 | the checkpoint |

That is the command alone. An alarm after it adds its own:

| The app | An order writes | The free plan's 100,000 row writes a day are about |
| --- | --- | --- |
| Has no policy, no process and no category with a [retention](/personal-data/retention/) | 9 rows, in one request | 11,000 orders |
| The project as scaffolded, whose category has a retention: the alarm records when the customer was last active | 14 to 16 rows, in two requests | 6,000 to 7,000 orders |

On the paid plan the first fifty million row writes a month are included. Beyond that, a million commands
of nine rows cost around nine dollars.

What adds rows, or requests:

- **An index on a view** adds a row to every read-model row a command inserts or changes.
- **A person's first personal value in a [category](/personal-data/categories/)** also writes their key,
  four or five rows more in that project.
- **A policy or process reaction** adds its own writes, and the alarm that runs it is one more request.
- **Personal data in a scheduled command, a dead letter, a snapshot or a remembered rejection** writes
  two more rows for each person it names, and as many again when it goes: the entry in the table that
  finds it by person for `forget` and the export, and that entry's index.
- **`"eventual"` consistency saves nothing.** Without policies, processes or a retention, each command then
  arms the alarm, which Cloudflare bills as one more row written, and the alarm is one more request. With them,
  the alarm runs after each command anyway and projects in the same request. What it buys is a command
  that answers sooner.

What costs little:

- **An event that nothing handles** costs only its own rows. Every subscriber
  [rests](/concepts/how-it-runs/) on it and the object arms no alarm for it. Once a whole batch of such
  events is waiting, one alarm moves the checkpoints past them, in one write each.
- **A [snapshot](/concepts/long-streams/#snapshots) subscriber** wakes the object only for the event that
  brings a snapshot.

`getLag()` costs reads, and a row read costs a thousandth of a row written. To tell a subscriber at rest
from one behind, it reads the events after each checkpoint, less than one batch, once per distinct
checkpoint. The object also asks it before arming its alarm. A health check that calls it every few
seconds pays those reads on every call.

A checkpoint the object cannot read leaves `maxLag` `null`. The object then tries again a retry interval
later, and still wakes at once for the new events of the other subscribers.
