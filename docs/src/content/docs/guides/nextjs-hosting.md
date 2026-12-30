---
title: Hosting with Next.js
description: How an app with Next.js runs in development, on a server of your own and on Vercel, what it logs, and how it serves several tenants.
---

This page is about where the app behind your [Next.js code](/guides/nextjs/) runs: in development, on a
server that stays up, on Vercel and for several tenants. You can write pages and actions without it. Read
it before you deploy.

## In development

`next dev` is all you run. A change to a module of `domain/` or `read/`, to anything they import, to
`bounda.config.ts` or to a `.env` file starts the app again on the next request that uses it, with no
restart. Editing a page does not.

- **While a module breaks a [convention](/reference/conventions/checks/)**, the terminal says which and
  the app goes on as it was.
- **After you delete a module**, Next.js reports it missing for a second or two, until the registry is
  written again.
- **A type outside `domain/` and `read/` that shapes a state**, as one in `lib/`, regenerates nothing
  when it changes: save a module of `domain/` too. With a `src/` folder this does not happen.
- **A module imported by a path computed as it runs**, `import(name)`, makes the app start again each time
  Next.js compiles a route.
- **With [`memory()`](/adapters/)**, starting again empties the store.

### The CLI

[`bounda`](/reference/cli/) runs on the same project, from its root. It reads `.env` alone, not
`.env.local` or `.env.production` as Next.js does, so keep in `.env` what both need, such as
`DATABASE_URL`. Node warns that `bounda.config.ts` has no module type while `package.json` does not say
`"type": "module"`, as one from `create-next-app` does not: the command works all the same.

### Checking types in CI

`next build` generates the types before it checks them. To check them without a build, generate them
first:

```bash
npx bounda generate --app-dir . && npx next typegen && npx tsc --noEmit
```

With a `src/` folder, it is `--app-dir src`.

With TypeScript 7 in the project, Next.js has to be 16.3 or newer. With 5.9, any 16.

## In production

`next build` and `next start`, or [`output: "standalone"`](https://nextjs.org/docs/app/api-reference/config/next-config-js/output)
in a container. One process answers requests and runs the background work.

- **The app starts with the server**, so what was pending when it stopped, an order to cancel or an email
  to send, goes on without waiting for a visit. If it cannot start, because its database is down, the
  server stays up and the next request that uses Bounda tries again.
- **The server ends its requests before it exits**, on `SIGTERM`. Background work it cuts short runs
  again at the next start, as [after a crash](/concepts/delivery-guarantees/).
- **To run the background work apart**, set `runtime: { role: "web" }` here, and run a second process with
  `role: "worker"` that calls `boot()` and `app.start()` ([roles](/guides/deployment/#roles)).
- **Several servers** need [PostgreSQL](/guides/deployment/#more-than-one-instance).

### In a container

- **Leave `.env` out of the image**, with a `.dockerignore`, and pass its variables when the container
  runs. A standalone build copies the file into its output, and the master key with it.
- **On SQLite, keep the files on a volume**, by an absolute path: the data, the keys and the ledger. A
  relative one, such as `./data/app.db`, falls inside the standalone build, and the next deployment
  starts with none.

### Before Next.js 16.5

From 16.5 the server starts the app by itself. Before, add a file beside `app/`, or the app starts with
the first request that uses it:

```ts
// instrumentation.ts
export { register } from "@bounda-dev/nextjs/instrumentation";
```

## On Vercel

Vercel stops the process between requests. So what a command leaves for later runs right after the
response. For what is due at a time, such as a [delayed command](/guides/deadlines-and-delays/), a
deadline or a retry, Bounda leaves a message in [Vercel's queues](https://vercel.com/docs/queues), which
wakes the app then, with or without visits.

A project that `create-bounda` made with PostgreSQL has the files below, and runs its functions in
Frankfurt (`fra1`), inside the `"eu"` its `location` declares: go to [what to do before the first
deploy](#before-the-first-deploy). In any other, write them. It takes a route and its trigger, and no
secret:

```ts
// app/api/bounda/route.ts
export { POST } from "@bounda-dev/nextjs/vercel";
```

```json
// vercel.json
{
  "functions": {
    "app/api/bounda/route.ts": {
      "experimentalTriggers": [{ "type": "queue/v2beta", "topic": "bounda" }]
    }
  }
}
```

With a `src/` folder, both paths start with `src/`. Without the two, the app works, but what is due waits
for the next visit, and the build says so. On a server of your own they do nothing. Vercel's queues are
in beta.

### Before the first deploy

1. **Create the databases**, on [PostgreSQL](/adapters/postgresql/): Vercel keeps no files between
   requests, so SQLite loses them. An app with personal data has three: the data, the [tenant's
   key](/personal-data/keys/) and the [forget ledger](/personal-data/forget-ledger/). On Neon, give each a
   project of its own. A restore there takes back [a whole
   branch](https://neon.com/docs/introduction/branch-restore), every database in it included, and the list
   of whom you deleted would go back with the data.
2. **Say where the functions run**, with [`regions`](https://vercel.com/docs/functions/configuring-functions/region)
   in `vercel.json`, or they run in Washington, D.C. Choose the one beside the databases. Personal data is
   opened there, so it has to be in the [`location`](/personal-data/transfers/) that `bounda.config.ts`
   declares, if it declares one: Bounda cannot check it.
   Moving to another jurisdiction changes both.
3. **Set the variables** your configuration reads, in the project's settings: the addresses of the
   databases and `BOUNDA_MASTER_KEY`. Make a new key for production, with `openssl rand -base64 32`, and
   keep a copy somewhere safe: without it, nobody can read the personal data again.
4. **Set them for Production alone.** A preview that has them works on the production data, with code nobody
   has merged. To use previews, give them databases and a key of their own.
5. **Keep `.env` out of what you upload.** The `vercel` command sends what git ignores too, and the
   deployed app would read your development key:

```bash
# .vercelignore
.env*
```

Then import the repository on Vercel, or run `vercel --prod`. The build passes without the variables, and
the first request that uses Bounda creates the tables.

`vercel build`, on your computer, packs `.env*` into the functions whatever `.vercelignore` says: move them
away first.

[The CLI](/reference/cli/), a rebuild for example, runs from your computer or your CI, with the same
variables.

### When it runs

- **A few seconds late**: between one and five in our tests, with the functions beside the database, and up
  to 26 with an ocean between them. Use a deadline to cancel an unpaid order, not to time a second.
- **What keeps failing** is tried again, up to a couple of minutes apart.
- **If Vercel stops the function** between a command and its message, what the command left waits for the
  next request that uses Bounda.
- **After [`bounda unfreeze-tenant`](/personal-data/freezing-a-tenant/)**, what the tenant had pending
  runs within the hour, or with its next request.

### After a deployment

What an earlier deployment had scheduled runs with the code in production now, after a rollback too. To
know which that is, the one that wakes asks your production domain.

- **A `proxy.ts` that sends everyone to sign in does not get in the way.** A firewall may, and so does
  Vercel's own deployment protection until you create its secret for automation. The work then runs with
  the earlier code, and the log says so.
- **Keep Vercel's system environment variables exposed**, as they are by default.
- **A preview wakes itself**, and runs what is due in the database it is given. Give it one of its own.
- **If you delete a deployment**, what it was to wake waits for the next request, of the same tenant if
  you have several.

### What Vercel sees

The message holds the tenant's name and a time, and nothing else of yours. Vercel keeps it for up to seven
days, so do not name a tenant after a person. Nobody can call the route from outside: it answers 404.

## What reaches the logs

Next.js logs the message and the stack of every error, in production too, and hands both to your error
tracker. A message may quote a person's email, and a log keeps it where `forget` never reaches. So **an
error nobody expected leaves `bounda` without its message**: with its class, its `code` and the lines
where it happened, and without its `cause` or its other fields.

| | In the log |
|---|---|
| An unexpected error inside Bounda, in a handler of yours included | Without its message |
| A refusal, such as a [rejection](/guides/commands/), that no action catches | With its message: word your rejections without personal data |
| An error Bounda words from names and ids alone, such as `ConcurrencyError` | With its message |
| What your own code throws outside Bounda, in a page, an action, `actor` or `tenant` | Whole. Next.js has no option to stop it |

`next dev` shows every error whole. To see them in production, set `BOUNDA_ERROR_TEXT=include`, or
[`runtime.telemetry.errorText: "include"`](/reference/observability/#error-text) in `bounda.config.ts`.
When the app cannot start, only the variable counts.

**Watch the log, not only the 500s.** A page that fails inside a `<Suspense>`, in a query or because its
tenant is refused, has already answered 200. Its error still reaches the log and `onRequestError`.

## Tenants

One app serves every request, for the tenant `BOUNDA_TENANT` names, `default` without it.

To give each tenant its own database and its own [key](/personal-data/keys/#tenants), name the tenant of
each request:

```ts
// lib/bounda.ts
import { createBounda } from "@bounda-dev/nextjs/server";
import { currentUser, requireUser } from "./session";

export const bounda = createBounda({
  actor: async () => (await currentUser())?.id,
  tenant: async () => (await requireUser()).tenant,
});
```

And export the configuration as a function of it:

```ts
// bounda.config.ts
import { defineConfig } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";

export default defineConfig(({ tenant }) => ({
  storage: postgresql({ url: process.env.DATABASE_URL!, schema: tenant }),
  // `runtime.personalData` stays as it was: one key store and one forget ledger serve every tenant.
}));
```

With one configuration for every tenant, each call is refused with a `ConfigurationError`: they would all
share a database. An app that serves a single tenant leaves `tenant` out and names it in `BOUNDA_TENANT`.
[A database serves one tenant](/personal-data/keys/#a-database-serves-one-tenant), so keep the name each
one started with.

**Read the tenant from the session.** A header, the host or a part of the address is the caller's to
write: taken as it comes, anyone reads any tenant's data. The `tenant` of the user is yours to keep, as
part of your authentication.

- `tenant` runs once per page, and once per call in an action or a route handler, for `bounda.as(…)` too.
- When it throws, or names no tenant, the request is refused and the [host
  log](/personal-data/host-log/) records it.
- In a `force-static` route it sees no cookies and no headers. Let it throw there rather than fall back to
  a tenant, whose data every other would see.

### When the address names it

`tenant` does not receive the route's `params`. For addresses such as `/acme/orders`, have `proxy.ts`
write the tenant in a header, over whatever the caller sent:

```ts
// proxy.ts
import { type NextRequest, NextResponse } from "next/server";

export const proxy = (request: NextRequest) => {
  const headers = new Headers(request.headers);
  headers.set("x-tenant", request.nextUrl.pathname.split("/")[1] ?? "");
  return NextResponse.next({ request: { headers } });
};
```

And check that the user belongs to it:

```ts
// lib/bounda.ts
import { createBounda } from "@bounda-dev/nextjs/server";
import { headers } from "next/headers";
import { currentUser, requireUser } from "./session";

export const bounda = createBounda({
  actor: async () => (await currentUser())?.id,
  tenant: async () => {
    const user = await requireUser();
    const tenant = (await headers()).get("x-tenant") ?? "";
    if (!user.tenants.includes(tenant)) throw new Error("Not a member of this tenant");
    return tenant;
  },
});
```

### One app per tenant

Each tenant's app starts on its first request, not with the server, and stays for the next ones. It stops
in two cases, and its next request starts it again:

| When | Option | Default |
|---|---|---|
| More tenants than this have an app: the one served least recently stops, once the calls it serves have ended | `max` | 100 |
| It had no request for this long: it stops at the next request of any tenant | `idleMs` | Fifteen minutes |

```ts
createBounda({ actor, tenant, tenantApps: { max: 20, idleMs: 5 * 60_000 } });
```

**A tenant whose app has stopped runs nothing**, a delayed command included, until its next request. On
Vercel its message wakes it, and there `tenantApps` does not count for the route that does: it keeps up to
100. With `BOUNDA_TENANT` set, the server starts that tenant's app and keeps it.

## What it does not run on

- **Next.js on Cloudflare**: [the adapter](/adapters/cloudflare/) has its own Worker, and [React
  Router](/guides/react-router-hosting/#on-cloudflare) runs there.
- **The Pages Router and the Edge runtime.**
- **Next.js 15 or older**: `withBounda` stops there and says what to install.
