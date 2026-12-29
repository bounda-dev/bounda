---
title: Hosting with React Router
description: How an app with React Router runs in development, in production and on Cloudflare, what it logs, and how it serves several tenants.
---

This page is about where the app behind your [React Router routes](/guides/react-router/) runs: in
development, in production on Node, for several tenants and on Cloudflare. You can write routes without
it. Read it before you deploy, but export [`handleError`](#logging-errors) from the start.

## Development and production on Node

`react-router dev` boots the app on the first request. `react-router-serve` runs the built app with
`runtime.role: "all"`, unless `bounda.config.ts` says otherwise: the web process also runs the
dispatcher and the scheduler.

To split them, set `runtime: { role: "web" }` in the web deployment, and run a second process with
`role: "worker"` that calls `boot()` and `app.start()`.

When booting fails, the request that triggered it gets the error, and the next request tries again.
Nothing exits the process.

### What differs in a build

| | `react-router dev` | `react-router build` |
|---|---|---|
| `.env`, read when the app boots | From the project root. A change needs the dev server restarted | From the directory the app runs in |
| `bounda.config.ts` and the registry | Read from the project, and again after a change | Bundled into the server build, which runs from wherever you deploy it, with neither file beside it |
| [The text of errors](/reference/observability/#error-text) in logs | Logged, message and stack | Left out, since a message may quote personal data |
| A layout that breaks a convention | Reported in the terminal | Fails the build |

- `.env` never overrides a variable that is already set.
- `runtime.telemetry.errorText` in `bounda.config.ts` decides the text of errors in both, and
  `BOUNDA_ERROR_TEXT`, in the environment or in `.env`, overrides it. On Cloudflare it goes [in
  `.dev.vars`](#variables-and-the-text-of-errors).

### Changing a module in development

A change under `app/domain` or `app/read`, or to `bounda.personal-data.ts` or `bounda.audit.ts`,
regenerates the types, and the next request boots an app from the new modules. A change to
`bounda.config.ts` boots a new one too. You restart nothing and run no second generator.

When a layout breaks a convention, the app keeps the modules and the registry of the last regeneration
that succeeded.

### In CI and fresh clones

`react-router typegen && tsc` needs the generated files first, so keep `bounda generate` as a script.

### In a component

A component that touches `@bounda-dev/react-router/app` gets a clear error: the client build receives a
stub. Use it in loaders, actions and middleware.

## Logging errors

React Router logs what a loader, an action or the render throws. Its default `handleError` logs the
message and the stack, in production too. A message may quote what the code read, a person's email
included, and a log keeps it in the clear, where `forget` never reaches.

Export Bounda's `handleError` from `app/entry.server.tsx`, and call it from the render's `onError`:

```tsx
// app/entry.server.tsx
import { handleError } from "@bounda-dev/react-router/app";

export { handleError };

export default function handleRequest(/* … */) {
  // React Router's default entry, with `onError` calling
  // `void handleError(error, { request })` where the default calls `console.error(error)`.
}
```

`create-bounda` writes the whole file: React Router's default entry for the runtime, with these two
changes. In an existing project, `react-router reveal entry.server` writes the default into `app/` to
start from. Without the file, or when it does not export `handleError`, the `bounda()` plugin warns when
the dev server or the build starts.

### What it logs

One line per error, with the method, the error's class and, for one of Bounda's, its `code`. The
message, the stack and the request's path, which may quote what a user typed, are there only with
`runtime.telemetry.errorText: "include"` or `BOUNDA_ERROR_TEXT=include` ([error
text](/reference/observability/#error-text)).

| | On Node | On Cloudflare |
|---|---|---|
| The line's message | `request failed` | `bounda request failed` |
| Where it goes | The console, as `boot()` writes | JSON lines, as the Durable Object writes |
| What it follows | The app's configuration once it has booted. Before that, `"include"` in the dev server and `"omit"` in a build | `BOUNDA_ERROR_TEXT` in the Worker's `env`, or else the configuration once a request has imported it |

- Like the default, it skips a request the client aborted.
- It unwraps what React Router throws itself, such as no route matching, to the error inside.
- On Cloudflare it never waits for an import, which the Worker could cancel once the response is sent.

## Tenants

On Node one app serves every request, for the tenant `BOUNDA_TENANT` names, `default` without it.

A project that serves several tenants, each with its own database and its own
[key](/personal-data/keys/#tenants), names the tenant of each request with the middleware's `tenant`
option, and exports its configuration as a function of the tenant:

```tsx
// app/root.tsx
export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({ tenant: ({ params }) => params.workspace ?? "default" }),
];
```

```ts
// bounda.config.ts
export default defineConfig(({ tenant }) => ({
  storage: sqlite({ path: `./data/${tenant}.db` }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: sqlite({ path: "./keys/tenant-keys.db" }),
      forgetLedger: { store: sqlite({ path: "./ledger/forget-ledger.db" }) },
    },
  },
}));
```

`tenant` receives what a middleware does, the `request`, the route's `params` and the `context`, and
returns a non-empty string. So the tenant can come from the URL, or from what an earlier middleware put
in the context, such as the signed-in user.

With one configuration for every tenant, every request that names one fails with a
`ConfigurationError`: they would all share a database. An app that serves a single tenant leaves
`tenant` out and names it in `BOUNDA_TENANT`.

### One app per tenant on Node

The host boots a tenant's app on its first request, with `boot({ tenant })`, and keeps it for the next
ones. It stops an app in two cases, and the tenant's next request boots it again:

| When | Option | Default |
|---|---|---|
| More tenants than this have an app: the one served least recently stops, once the requests it serves have ended | `tenantApps.max` | `DEFAULT_TENANT_APPS`, 100 |
| It had no request for this long: it stops at the next request of any tenant | `tenantApps.idleMs` | `DEFAULT_TENANT_IDLE_MS`, fifteen minutes |

```ts
// vite.config.ts
bounda({ tenantApps: { max: 20, idleMs: 5 * 60_000 } });
```

- An `idleMs` of `Infinity` never stops one for being idle.
- `dispose()`, or a change to the configuration in development, stops them all.
- Each app runs its own dispatcher and worker in the process. With more tenants than one process serves
  well, run several, each serving some, or move to Cloudflare, where each tenant is its own Durable
  Object.

### A request without a tenant it can reach

| The request | What happens | Recorded as |
|---|---|---|
| Its `tenant` throws, or names no store | It is refused | `tenant-unresolved` |
| Its tenant was [forgotten](/personal-data/forgetting-a-tenant/) | Every call rejects with `TenantForgottenError`, which `failure()` turns into a [410](/guides/react-router/#errors-from-the-domain) | `tenant-forgotten`, for each call |
| Its tenant is [frozen](/personal-data/freezing-a-tenant/) | A call that writes rejects with `TenantFrozenError`, which `failure()` turns into a 423 | `tenant-frozen`, for each call |

Each goes to the [host log](/personal-data/host-log/).

## On Cloudflare

With `storage: cloudflare()` in `bounda.config.ts`, the app runs in a Durable Object, one per tenant.
React Router runs in the Worker in front of it, through
[`@cloudflare/vite-plugin`](https://developers.cloudflare.com/workers/vite-plugin/), and each loader and
action reaches the tenant's object over RPC.

A new project comes ready:

```bash
npm create bounda@latest my-app -- --runtime cloudflare --framework react-router
```

In an existing one, install the packages:

```bash
npm install @bounda-dev/core @bounda-dev/react-router @bounda-dev/cloudflare
npm install -D @bounda-dev/cli @cloudflare/vite-plugin wrangler
```

The `bounda()` plugin, the routes and `app/root.tsx` stay [as on Node](/guides/react-router/#set-it-up),
and the Worker needs four more things. The Cloudflare plugin:

```ts
// vite.config.ts
import { bounda } from "@bounda-dev/react-router/vite";
import { cloudflare } from "@cloudflare/vite-plugin";
import { reactRouter } from "@react-router/dev/vite";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [cloudflare({ viteEnvironment: { name: "ssr" } }), bounda(), reactRouter()],
});
```

An entry for the Worker, which exports its Durable Objects:

```ts
// workers/app.ts
import { createBoundaKeeper, createBoundaObject } from "@bounda-dev/cloudflare";
import { createRequestHandler } from "react-router";
import { registry } from "../.bounda/registry.ts";
import config from "../bounda.config.ts";

export class Store extends createBoundaObject({ registry, config }) {}
// Each tenant's key and forget ledger, apart from its store: see the adapter's tenant keys.
export class Keeper extends createBoundaKeeper({ registry, config }) {}

const handler = createRequestHandler(
  () => import("virtual:react-router/server-build"),
  import.meta.env.MODE,
);

export default { fetch: (request: Request) => handler(request) };
```

Its configuration:

```jsonc
// wrangler.jsonc
{
  "name": "my-app",
  "main": "./workers/app.ts",
  "compatibility_date": "2026-09-21",
  "durable_objects": {
    "bindings": [
      { "name": "STORE", "class_name": "Store" },
      { "name": "KEEPER", "class_name": "Keeper" }
    ]
  },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Store", "Keeper"] }]
}
```

And a tenant in the middleware:

```tsx
// app/root.tsx
// One store for every request. Name one per customer instead to keep their data apart.
export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({ tenant: () => "default" }),
];
```

### The tenant is required

Every tenant is its own object, with its own events and read models. A single tenant is a choice, so
there is no default: `boundaMiddleware()` without a `tenant` throws a `ConfigurationError` that says what
to pass, when `app/root.tsx` loads. The function is [the one Node takes](#tenants). It runs the first
time a request uses `bounda`, once per request.

### Which object a request reaches

- The binding is `STORE`, unless the configuration names another with `cloudflare({ binding })`.
- The object is in the jurisdiction `cloudflare({ jurisdiction })` names, as [on the
  adapter](/adapters/cloudflare/data-location/). `create-bounda` writes `"eu"`.
- The Worker holds a client of the object, so there is no app to boot there: the first request imports
  the configuration, and `dispose()` does nothing.
- Policies, processes and scheduled commands run in the object's alarm, as [on the
  adapter](/adapters/cloudflare/#how-it-runs).

### Running and deploying it

- `react-router dev` runs the Worker and the object in `workerd`, as in production. A change under
  `app/domain` or `app/read` reloads both.
- `react-router build` writes the Worker and its `wrangler.json`, and `wrangler deploy` deploys it.
- With `storage: cloudflare()` but without `@cloudflare/vite-plugin`, the server runs in Node, which
  cannot import the Workers runtime. The first request fails, saying to add the plugin.

### Variables and the text of errors

Bounda loads no `.env` here. The Worker's variables and secrets come from Wrangler, locally from
`.dev.vars`, and port implementations receive them as `env` in `create`.

The configuration is the same bundle in development and in production, so the text of errors comes from
`.dev.vars`. `BOUNDA_ERROR_TEXT=include` there makes the Durable Object's logs, and `handleError` in the
Worker, carry it under `react-router dev` and `wrangler dev`. A deployment never reads `.dev.vars`, so it
logs without it. `create-bounda` writes that line.

## Options

`bounda()` in `vite.config.ts` takes:

| Option | Default | What it does |
|---|---|---|
| `consistency` | `"read-your-writes"` | `"read-your-writes"` [reads its own writes](/guides/react-router/#reading-what-you-just-wrote); `"eventual"` serves the app as booted |
| `debounceMs` | `100` | Quiet time after a change before regenerating, which Vite waits for before it reloads the changed module |
| `tenantApps` | `{ max: 100, idleMs: 900000 }` | With a `tenant` on Node: how many tenants' apps run at once, and for how long one is kept without a request |

## Without the plugin

`createBounda()` from `@bounda-dev/react-router` is what the plugin's module calls on Node. Call it
yourself in a server module when the plugin does not fit:

```ts
// app/bounda.server.ts
import { boot } from "@bounda-dev/core/node";
import { createBounda } from "@bounda-dev/react-router";
import { registry } from "../.bounda/registry.ts";

export const { bounda, boundaMiddleware, dispose, handleError } = createBounda({
  boot: (args) => boot({ ...args, registry, importConfig: () => import("../bounda.config.ts") }),
});
```

| Option | Default | What it is |
|---|---|---|
| `boot` | `boot()` | How to create the app. With a `tenant`, it is called with `{ tenant }`, once per tenant's app: pass it to `boot()`, since a request is refused when the app serves another tenant |
| `consistency`, `tenantApps` | As the plugin's | The [plugin's options](#options) |
| `key` | `"bounda.app"` | Where the running app is kept on `globalThis`, one app per key |
| `registry` | | Whose `bounda.audit.ts` receives the [host log](/personal-data/host-log/). The plugin passes the project's |
| `logger` | `createConsoleLogger()` | Where `handleError` logs, and the host log without `bounda.audit.ts` |
| `errorText` | `"omit"` | What `handleError` follows before an app has booted |
| `witness` | | [For a test](/personal-data/testing/#an-app-built-otherwise), from `createWitness()`. The boot of every app it serves receives it, and what a request throws is logged through it |

- The `boundaMiddleware` it returns takes `actor` and `tenant`, as the plugin's does.
- `dispose()` stops the running app and forgets it. It resolves once every app booted under that key has
  stopped.
- Export `handleError` from `app/entry.server.tsx`, as [above](#logging-errors).
- Import `failure` from `@bounda-dev/react-router`.

Import the registry by value and the configuration through `importConfig`, as above. The build then
bundles both, and a change to either re-evaluates this file in development. `createBounda` stops the app
booted before, and the next request boots a new one once that stop has finished, so the two never hold
the storage at the same time.

### Without it on Cloudflare

`createBounda` from `@bounda-dev/react-router/cloudflare` takes the configuration instead, and reads the
binding from the Worker's `env`. Its middleware requires the `tenant`:

```ts
// app/bounda.server.ts
import { createBounda } from "@bounda-dev/react-router/cloudflare";
import config from "../bounda.config.ts";

export const { bounda, boundaMiddleware, handleError } = createBounda({ config });

// app/root.tsx
export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({ tenant: ({ params }) => params.workspace ?? "default" }),
];
```

It takes `consistency` and `registry` as on Node, and a `logger` for `handleError` and the host log,
`workersLogger` from `@bounda-dev/cloudflare` by default. It throws `ConfigurationError`:

- when `storage` is not `cloudflare()`;
- when the Worker has no such binding;
- for a `consistency` it does not know;
- from `boundaMiddleware`, without a `tenant` function.

## How the dev server regenerates

- Vite reads the modules under `app/domain` and `app/read`, and `.bounda/registry.ts`, as the last
  regeneration read and wrote them.
- The app compares a module's `on`, `formerly` or `merged` with what the generator read of it, as it
  starts. An edit to one never meets that comparison half done, even when saved while the generator runs.
- Until the regeneration for a change has run, requests are served by the app as it was.
- Closing the dev server waits for a regeneration already running, and drops one still waiting for its
  quiet time. Nothing writes to the project after the server has gone.
