---
title: Multi-tenant SaaS on Cloudflare Workers, with one isolated database per tenant
description: Give every customer of a B2B SaaS a database of their own on Cloudflare Workers, and keep the business logic in one place. A working example with sign-in, approvals, timers, and a customer who leaves.
---

You are building a B2B SaaS on Cloudflare Workers, and each customer's data has to live in a database of
its own. Cloudflare gives you the database: a [Durable
Object](https://developers.cloudflare.com/durable-objects/) has its own SQLite, and you can have one for
each customer. What it leaves to you is the backend: where the rules live, who creates the tables in
every database, what runs later when no request comes in, and how a customer's data goes when they do.

Bounda is a TypeScript framework for that part, and on Cloudflare **every tenant is its own Durable
Object**. You write the business logic once, as small files that never mention a tenant. The one line that
picks the database is where a request comes in:

```ts
tenantOf: (request) => sessionOf(request)?.tenant ?? "",
```

This page builds the backend of an expenses app on it. Someone submits an expense, someone else in their
company approves it, and one that nobody looks at for two days sends a reminder.

## Start from a project

```bash
npm create bounda@latest expenses -- --runtime cloudflare
```

It runs as it is, with an order as its example, and needs no Cloudflare account until you deploy it. Its
`wrangler.jsonc` binds two Durable Objects for each tenant: `Store`, with their data, and `Keeper`, with the
key that opens the personal part of it.

Add the files below. Nothing registers them: a file's folder and name say what it is.

## The business logic

What can happen to an expense, each a file:

```ts
// app/domain/expense/expense-submitted.ts
import type { Event } from "./+types/expense-submitted";

export const payload = ({ z, person, personal }: Event.PayloadArgs) =>
  z.object({
    submittedBy: person(z.string()),
    amount: z.number().positive(),
    description: personal(z.string()),
  });

export const begin = ({ event }: Event.BeginArgs) => ({
  status: "waiting" as const,
  submittedBy: event.payload.submittedBy,
});
```

```ts
// app/domain/expense/expense-decided.ts
import type { Event } from "./+types/expense-decided";

export const payload = ({ z }: Event.PayloadArgs) => z.object({ approved: z.boolean() });

export const evolve = () => ({ status: "decided" as const });
```

Two commands hold the rules. `actor` is whoever is signed in, and you will see below where it comes from:

```ts
// app/domain/expense/commands/submit-expense.ts
import type { Command } from "./+types/submit-expense";

export const payload = ({ z, person, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    expenseId: notPersonal(z.uuid()),
    submittedBy: person(z.string()),
    amount: z.number().positive(),
    description: personal(z.string().min(1)),
  });

export const rejections = () => ({
  AlreadySubmitted: "This expense was already submitted",
  NotYours: "You can only submit an expense of your own",
});

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  const { submittedBy, amount, description } = command.payload;
  if (submittedBy !== command.metadata.actor) return reject("NotYours");
  if (state.status !== undefined) return reject("AlreadySubmitted");
  return [events.expenseSubmitted({ submittedBy, amount, description })];
};
```

```ts
// app/domain/expense/commands/decide-expense.ts
import type { Command } from "./+types/decide-expense";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({ expenseId: notPersonal(z.uuid()), approved: z.boolean() });

export const rejections = () => ({
  NotWaiting: "This expense is not waiting for a decision",
  NotYours: "Someone else has to decide on your expense",
});

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  const { actor } = command.metadata;
  if (state.status !== "waiting") return reject("NotWaiting");
  if (actor === undefined || actor === state.submittedBy) return reject("NotYours");
  return [events.expenseDecided({ approved: command.payload.approved })];
};
```

None of it knows there are tenants. `decideExpense` with the id of another company's expense answers
`NotWaiting`, because in this company's database there is no such expense.

## What runs later, in each tenant

A [process](/guides/processes/) waits for a decision, for two days at most:

```ts
// app/domain/expense/processes/decision/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.expense.ExpenseSubmitted],
  completedBy: [events.expense.ExpenseDecided],
  timeout: "48h",
});
```

```ts
// app/domain/expense/processes/decision/at-timeout.ts
import type { Process } from "./+types/at-timeout";

export const handler = async ({ aggregateId, notifier, idempotencyKey }: Process.DeadlineArgs) => {
  await notifier({ text: `Expense ${aggregateId} has waited for two days`, idempotencyKey });
};
```

There is no cron that goes through your customers. Each tenant's object wakes itself up when something of
its own is due, and sleeps until then.

`notifier` is a [port](/guides/ports/): an interface, and a file that fulfils it. The file is told which
tenant it works for, so each one can have its own channel or API key. This one prints; yours calls your
provider:

```ts
// app/domain/expense/notifier.ts
export interface NotifierArgs {
  readonly text: string;
  readonly idempotencyKey: string;
}

export interface Notifier {
  (args: NotifierArgs): Promise<void>;
}
```

```ts
// app/domain/expense/infrastructure/notifier/console.ts
import type { CreateImplementation } from "@bounda-dev/core";
import type { Notifier } from "../../notifier";

export const create: CreateImplementation<Notifier> =
  ({ tenant }) =>
  async ({ text, idempotencyKey }) => {
    console.log(`[${tenant}] ${text} (${idempotencyKey})`);
  };
```

## What the screens read

A [read model](/guides/read-models/) is a table, which Bounda creates in every tenant's database and keeps
up to date from the events:

```ts
// app/read/expenses/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  expenseId: f.string().primaryKey().notPersonal(),
  submittedBy: f.string().index().person(),
  amount: f.number(),
  description: f.string().personal(),
  status: f.string().notPersonal(),
  decidedBy: f.string().optional().notPersonal(),
});
```

```ts
// app/read/expenses/projections/expense/expense-submitted.ts
import type { Projection } from "./+types/expense-submitted";

export const project = async ({ event, table }: Projection.Args) => {
  await table.upsert({ expenseId: event.aggregateId, ...event.payload, status: "waiting" });
};
```

```ts
// app/read/expenses/projections/expense/expense-decided.ts
import type { Projection } from "./+types/expense-decided";

export const project = async ({ event, table }: Projection.Args) => {
  await table.update(
    { expenseId: event.aggregateId },
    {
      status: event.payload.approved ? "approved" : "rejected",
      decidedBy: event.metadata.actor ?? "nobody",
    },
  );
};
```

```ts
// app/read/expenses/queries/list-expenses.ts
import type { Query } from "./+types/list-expenses";

export const repository = ({ table }: Query.RepositoryArgs) => table.findMany({});

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
```

The query has no `where tenant_id = …`, so there is none to forget. It can only read the database it runs
in.

## Where a request finds its tenant

The tenant comes from who is signed in, never from something the caller can write, such as a header or a
part of the address. This file stands for your authentication:

```ts
// src/session.ts
export interface Session {
  readonly userId: string;
  readonly tenant: string;
}

// Yours checks a cookie or a token, and reads which company the user belongs to.
const SESSIONS = new Map<string | null, Session>([
  ["Bearer ana", { userId: "ana", tenant: "acme" }],
  ["Bearer bo", { userId: "bo", tenant: "acme" }],
  ["Bearer eva", { userId: "eva", tenant: "globex" }],
]);

export const sessionOf = (request: Request): Session | undefined =>
  SESSIONS.get(request.headers.get("authorization"));
```

And the Worker, in place of the one in the project:

```ts
// src/worker.ts
import { createBoundaKeeper, createBoundaObject, createWorker } from "@bounda-dev/cloudflare";
import { registry } from "../.bounda/registry.ts";
import config from "../bounda.config.ts";
import { sessionOf } from "./session.ts";

export class Store extends createBoundaObject({ registry, config }) {}
export class Keeper extends createBoundaKeeper({ registry, config }) {}

const api = createWorker({
  config,
  registry,
  tenantOf: (request) => sessionOf(request)?.tenant ?? "",
  actorOf: (request) => sessionOf(request)?.userId,
});

export default {
  ...api,
  fetch: (request, env, ctx) =>
    sessionOf(request) === undefined
      ? new Response("Sign in first", { status: 401 })
      : api.fetch!(request, env, ctx),
} satisfies ExportedHandler<Env>;
```

That is an API with every command and query, as `POST /commands/<name>` and `POST /queries/<name>`. The
project's own page, in `public/`, signs nobody in, so it stops working: put your front end there. For
routes of your own, or a router you already use, call [the same commands and
queries](/adapters/cloudflare/http-api/#a-worker-of-your-own) from them.

Run `npm run dev`, and submit an expense as Ana, who works at Acme:

```bash
curl localhost:8787/commands/submitExpense -H 'authorization: Bearer ana' \
  -d '{"expenseId":"018f6a5e-4c3c-7c1e-9d4b-0b2c4a1d8e01","submittedBy":"ana","amount":42,"description":"Train"}'

curl localhost:8787/queries/listExpenses -X POST -H 'authorization: Bearer bo'   # Acme: the expense
curl localhost:8787/queries/listExpenses -X POST -H 'authorization: Bearer eva'  # Globex: []
```

Globex had no database until Eva's request. Nothing provisions one: it is created, with its tables, the
first time somebody reaches it.

### With React Router

The files under `app/domain` and `app/read` are the same. Start from
`npm create bounda@latest expenses -- --runtime cloudflare --framework react-router`, and the tenant goes in
`app/root.tsx`, in place of the Worker above:

```tsx
export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({
    tenant: ({ request }) => requireSession(request).tenant,
    actor: ({ request }) => sessionOf(request)?.userId,
  }),
];
```

`requireSession` is your `sessionOf`, throwing a `Response` with a 401 when nobody is signed in. `tenant` is
asked only when a route uses Bounda, so your sign-in page, which does not, stays open to everyone. Loaders
and actions call `context.get(bounda).queries.listExpenses()` and
`context.get(bounda).commands.submitExpense(…)`, as [on any other host](/guides/react-router/).

## Test it, with a database for each tenant

The tests run in `workerd`, the runtime Cloudflare deploys to, on real Durable Objects. This file replaces
the project's `tests/api.test.ts`, which knows nothing of sessions:

```ts
// tests/api.test.ts
import { SELF } from "cloudflare:test";
import { expect, it } from "vitest";

const as = (user: string, path: string, body: unknown = {}) =>
  SELF.fetch(`http://example.com/${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${user}` },
    body: JSON.stringify(body),
  });

it("keeps each company's expenses in its own database", async () => {
  const expenseId = crypto.randomUUID();
  const expense = { expenseId, submittedBy: "ana", amount: 42, description: "Train to Bilbao" };
  expect((await as("ana", "commands/submitExpense", expense)).status).toBe(200);

  // Eva is at another company: she sees nothing, and cannot approve it even knowing its id.
  expect(await (await as("eva", "queries/listExpenses")).json()).toEqual([]);
  const decision = { expenseId, approved: true };
  expect((await as("eva", "commands/decideExpense", decision)).status).toBe(409);

  // Ana cannot approve her own. Bo, at the same company, can.
  expect((await as("ana", "commands/decideExpense", decision)).status).toBe(409);
  expect((await as("bo", "commands/decideExpense", decision)).status).toBe(200);
  expect(await (await as("bo", "queries/listExpenses")).json()).toMatchObject([
    { expenseId, submittedBy: "ana", status: "approved", decidedBy: "bo" },
  ]);
});

it("serves nobody who is not signed in", async () => {
  expect((await as("mallory", "queries/listExpenses")).status).toBe(401);
});
```

The two days need no waiting, with a clock the test moves:

```ts
// tests/reminder.test.ts
import { createTestApp } from "@bounda-dev/core/testing";
import { env } from "cloudflare:test";
import { expect, it } from "vitest";
import { registry } from "../.bounda/registry.ts";

const HOUR = 3_600_000;

it("sends a reminder once an expense has waited for two days", async () => {
  const sent: string[] = [];
  const notifier = async ({ text }: { readonly text: string }) => void sent.push(text);
  const { app, clock } = await createTestApp({ registry, env, ports: { expense: { notifier } } });
  const expenseId = crypto.randomUUID();
  const expense = { expenseId, submittedBy: "ana", amount: 42, description: "Train" };
  await app.as("ana").commands.submitExpense(expense);
  await app.runUntilIdle();

  clock.advance(47 * HOUR);
  await app.runUntilIdle();
  expect(sent).toEqual([]);

  clock.advance(HOUR);
  await app.runUntilIdle();
  expect(sent).toEqual([`Expense ${expenseId} has waited for two days`]);
  await app.stop();
});
```

## When a customer leaves

They take their data with them, and then it goes. Both are calls on their own database, for a route only
your operators reach:

```ts
// src/leaving.ts
import { connect, tenantStub } from "@bounda-dev/cloudflare";
import { tenantExportJsonLines } from "@bounda-dev/core";
import config from "../bounda.config.ts";

export interface LeavingArgs {
  readonly env: Env;
  readonly tenant: string;
  readonly operatorId: string;
}

const storeOf = ({ env, tenant, operatorId }: LeavingArgs) =>
  connect(tenantStub({ config, env, tenant })).as(operatorId);

// Stops every change, and answers with all they have, one JSON per line.
export const handBack = async (args: LeavingArgs) => {
  const store = storeOf(args);
  await store.freezeTenant(args.tenant);
  return new Response(tenantExportJsonLines(await store.exportTenant(args.tenant)));
};

// Cannot be undone: only once the file is checked.
export const erase = (args: LeavingArgs) => storeOf(args).forgetTenant(args.tenant);
```

Save what `handBack` answers, and before anything else check that the file is whole, since a connection can
drop halfway:

```bash
npx bounda check-tenant-export acme.jsonl
```

`erase` destroys the tenant's key, so nothing marked `personal` opens again, not even in the 30 days of
history Cloudflare keeps of the object, and then [empties the
database](/personal-data/forgetting-a-tenant/). The other customers do not notice. One employee who asks to
be deleted is `forget("ana")`, on the same store.

## Deploy it

```bash
openssl rand -base64 32
npx wrangler secret put BOUNDA_MASTER_KEY
npm run deploy
```

The first line prints a key and the second asks for it. Keep a copy: without it, no personal data opens.
Decide first where the data lives. The project says `jurisdiction: "eu"` in `bounda.config.ts`, and [an object never
moves](/adapters/cloudflare/data-location/).

## What happens when

| | |
| --- | --- |
| A new customer signs up | Their first request creates their database |
| You deploy a new version | Each tenant's object brings its own tables up to date the first time it wakes |
| You add a read model | Each tenant's is filled from their first event, when their next command arrives. Until then it is empty, unless you call [`rebuildReadModel`](/adapters/cloudflare/#rebuilds-run-in-slices) for that tenant |
| A customer sends too much traffic | They slow down their own object, which handles in the order of a thousand requests a second. The others have theirs |
| A customer wants yesterday's data back | You [restore their object](/guides/backups/#durable-object) alone, to a moment of the last 30 days |
| Someone asks who approved an expense | Every event keeps who caused it and when |

## What it does not do

- **It does not sign anyone in**, and it does not know which user belongs to which company. Keep that, and
  the list of your customers, in a place of their own, such as D1 or your authentication provider.
- **It does not query across tenants.** A report on all your customers has no database to run on. Send what
  it needs out of each one with a [policy](/guides/policies/), to a queue or a table of yours.
- **A tenant has to fit in one object**: [10 GB on the paid plan, 1 GB on the free
  one](https://developers.cloudflare.com/durable-objects/platform/limits/), in one region.
- **A field of a read model cannot be removed or renamed in place** on Cloudflare: the object refuses to
  start. Add a read model under another name and move your queries to it. The old table [goes with the first
  forgetting it misses](/personal-data/read-models/#a-read-model-renamed-or-deleted).

[What it costs](/adapters/cloudflare/#what-it-costs) counts the rows each command writes, which is what
Cloudflare bills first. Bounda is 0.x: [what is not there yet](/reference/limitations/) is worth reading
before you rely on it.
