---
title: Full history and GDPR erasure in Next.js or React Router
description: Keep every change your app makes, show how anything stood on any day, and still delete a customer's personal data. One working example, for Next.js and for React Router, on PostgreSQL.
---

You need the full history of every change, to explain how things stood on any past day. You also need
to delete a customer's personal data when they ask. The two pull apart: a history is worth keeping
because nobody can erase it.

Bounda does both in one app. Every change is stored as an event and never edited, and personal fields
are encrypted under a key of the person they describe. Deleting the person destroys the key: **the
history stays whole, and what was theirs reads as `null`**, in every event and in every table built
from them.

This page builds it, for [Next.js](#in-nextjs) and for [React Router](#in-react-router): customers, the
plan each one is on, and their email. The first three sections are the same for both.

## What changes, and whose data it is

Each kind of change is a file. This one says a customer registered, and marks the email as personal:

```ts
// app/domain/customer/customer-registered.ts
import type { Event } from "./+types/customer-registered";

export const payload = ({ z, personal, notPersonal }: Event.PayloadArgs) =>
  z.object({ email: personal(z.string()), plan: notPersonal(z.string()) });

export const begin = ({ event }: Event.BeginArgs) => ({ plan: event.payload.plan });
```

```ts
// app/domain/customer/plan-changed.ts
import type { Event } from "./+types/plan-changed";

export const payload = ({ z, notPersonal }: Event.PayloadArgs) =>
  z.object({ plan: notPersonal(z.string()) });

export const evolve = ({ event }: Event.EvolveArgs) => ({ plan: event.payload.plan });
```

A text field that says neither `personal` nor `notPersonal` does not compile. The person is the
customer, since the event is on their own [aggregate](/guides/events/); an order would [name
them](/personal-data/marking/) with `person`.

A command decides whether a change may happen:

```ts
// app/domain/customer/commands/register-customer.ts
import type { Command } from "./+types/register-customer";

export const payload = ({ z, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    customerId: notPersonal(z.uuid()),
    email: personal(z.email()),
    plan: notPersonal(z.enum(["free", "team", "business"])),
  });

export const rejections = () => ({ AlreadyRegistered: "This customer is already registered" });

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.plan !== undefined) return reject("AlreadyRegistered");
  const { email, plan } = command.payload;
  return [events.customerRegistered({ email, plan })];
};
```

```ts
// app/domain/customer/commands/change-plan.ts
import type { Command } from "./+types/change-plan";

export const payload = ({ z, notPersonal }: Command.PayloadArgs) =>
  z.object({
    customerId: notPersonal(z.uuid()),
    plan: notPersonal(z.enum(["free", "team", "business"])),
  });

export const rejections = () => ({ NotRegistered: "There is no such customer" });

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.plan === undefined) return reject("NotRegistered");
  if (state.plan === command.payload.plan) return [];
  return [events.planChanged({ plan: command.payload.plan })];
};
```

## The history, as a table

A [read model](/guides/read-models/) is a table built from the events. This one has a row for each
change, with the customer as they were right after it:

```ts
// app/read/customer-history/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  changeId: f.string().primaryKey().notPersonal(),
  customerId: f.string().index().person(),
  version: f.number(),
  change: f.string().notPersonal(),
  changedAt: f.date(),
  changedBy: f.string().notPersonal(),
  email: f.string().personal(),
  plan: f.string().notPersonal(),
});
```

```ts
// app/read/customer-history/projections/customer/every-change.ts
import type { Projection } from "./+types/every-change";

export const on = ["CustomerRegistered", "PlanChanged"];

export const project = async ({ event, table }: Projection.Args) => {
  const [before] = await table.findMany({
    where: { customerId: event.aggregateId },
    orderBy: { field: "version", direction: "desc" },
    limit: 1,
  });
  await table.upsert({
    changeId: event.id,
    customerId: event.aggregateId,
    version: event.version,
    change: event.type,
    changedAt: new Date(event.timestamp),
    changedBy: event.metadata.actor ?? "nobody",
    email: event.type === "CustomerRegistered" ? event.payload.email : (before?.email ?? null),
    plan: event.payload.plan,
  });
};
```

Two queries read it: every change, and the customer on a given day.

```ts
// app/read/customer-history/queries/customer-history.ts
import type { Query } from "./+types/customer-history";

export const payload = ({ z }: Query.PayloadArgs) => z.object({ customerId: z.uuid() });

export const repository = ({ table, customerId }: Query.RepositoryArgs) =>
  table.findMany({ where: { customerId }, orderBy: { field: "version", direction: "asc" } });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
```

```ts
// app/read/customer-history/queries/customer-as-of.ts
import type { Query } from "./+types/customer-as-of";

export const payload = ({ z }: Query.PayloadArgs) =>
  z.object({ customerId: z.uuid(), at: z.date() });

export const repository = ({ table, customerId, at }: Query.RepositoryArgs) =>
  table.findMany({
    where: { customerId, changedAt: { lte: at } },
    orderBy: { field: "version", direction: "desc" },
    limit: 1,
  });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData[0] ?? null;
```

A question nobody thought of yet is another read model: it is [filled from the first
event](/guides/rebuilding/), not from the day you add it.

## The database, and two small stores

The events and the tables live in your PostgreSQL. Two more databases hold what must not travel in its
backups: the key that opens the others, and the list of who was deleted, so that a restored backup
[deletes them again](/personal-data/restores/).

```ts
// bounda.config.ts
import { defineConfig, masterKey } from "@bounda-dev/core/config";
import { postgresql } from "@bounda-dev/postgresql";

export default defineConfig({
  storage: postgresql({ url: process.env.DATABASE_URL! }),
  runtime: {
    personalData: {
      keyWrapper: masterKey({ from: "BOUNDA_MASTER_KEY" }),
      tenantKeys: postgresql({ url: process.env.TENANT_KEYS_URL! }),
      forgetLedger: { store: postgresql({ url: process.env.FORGET_LEDGER_URL! }) },
    },
  },
});
```

```bash
# .env, out of version control
BOUNDA_MASTER_KEY= # openssl rand -base64 32
DATABASE_URL=postgres://user:password@localhost:5432/shop
TENANT_KEYS_URL=postgres://user:password@localhost:5432/shop_keys
FORGET_LEDGER_URL=postgres://user:password@localhost:5432/shop_ledger
```

Create the three databases; Bounda creates its tables in them. [Where the keys
live](/personal-data/keys/) says what each one protects.

## In Next.js

Bounda has no package for Next.js and needs none: the app is an object your server code calls. This was
run on Next.js 16.5 with the App Router, in `next dev` and in `next build` with `next start`.

```bash
npm install @bounda-dev/core @bounda-dev/postgresql
npm install -D @bounda-dev/cli typescript@~7.0
```

Bounda's files live in `app/`, beside your routes. A folder without a `page` or a `route` file is not a
route, so Next.js serves none of them. The types come from `bounda generate`, which goes before every
build, in `package.json`:

```json
"build": "bounda generate && next build"
```

With your routes in `src/app`, it is `bounda generate --app-dir src/app`, Bounda's files go there, and
`src/lib/bounda.ts` imports from one level further up.

And two lines in `tsconfig.json`, since the generated files are in a hidden folder and import each other
by their full name:

```json
"compilerOptions": { "allowImportingTsExtensions": true },
"include": [".bounda/**/*"]
```

Add them to what is there, then run `npx bounda generate`. One module starts the app, the first time a
request needs it:

```ts
// lib/bounda.ts
import { type BoundaApp, readYourWrites } from "@bounda-dev/core";
import { boot } from "@bounda-dev/core/node";
import { connection } from "next/server";
import { registry } from "../.bounda/registry";

const start = async () => {
  const app = await boot({
    registry,
    importConfig: () => import("../bounda.config"),
    signals: false, // Next.js finishes its requests before it exits, and they need the app
  });
  app.start();
  return readYourWrites(app);
};

// Next.js can load this module more than once in a process, so the app is kept where all see it.
const shared = globalThis as typeof globalThis & { bounda?: Promise<BoundaApp> | undefined };

export const bounda = async () => {
  await connection(); // waits for a request, so nothing starts while Next.js prerenders
  shared.bounda ??= start().catch((error) => {
    shared.bounda = undefined; // the next request tries again
    throw error;
  });
  return shared.bounda;
};
```

Server Actions run the commands. Anyone can call one, so each asks who is there first:

```ts
// lib/session.ts
// Your authentication: the id of the signed-in member of staff, or an error when there is none.
export const requireStaff = async () => "staff-7";
```

```ts
// app/customers/actions.ts
"use server";

import { refresh } from "next/cache";
import { redirect } from "next/navigation";
import { bounda } from "../../lib/bounda";
import { requireStaff } from "../../lib/session";

export const register = async (form: FormData) => {
  const app = (await bounda()).as(await requireStaff());
  const customerId = crypto.randomUUID();
  await app.commands.registerCustomer({
    customerId,
    email: String(form.get("email")),
    plan: "free",
  });
  redirect(`/customers/${customerId}`);
};

export const changePlan = async (customerId: string, plan: "free" | "team" | "business") => {
  const app = (await bounda()).as(await requireStaff());
  await app.commands.changePlan({ customerId, plan });
  refresh();
};

export const forget = async (customerId: string) => {
  const app = (await bounda()).as(await requireStaff());
  await app.forget(customerId);
  refresh();
};
```

```tsx
// app/customers/page.tsx
import { register } from "./actions";

export default function Customers() {
  return (
    <form action={register}>
      <input name="email" type="email" aria-label="Email" required />
      <button type="submit">Register</button>
    </form>
  );
}
```

And a page shows the history. With `?at=2026-03-01` in its address, it also says how the customer stood
as that day began, in UTC:

```tsx
// app/customers/[customerId]/page.tsx
import { Suspense } from "react";
import { bounda } from "../../../lib/bounda";
import { requireStaff } from "../../../lib/session";
import { changePlan, forget } from "../actions";

type Props = PageProps<"/customers/[customerId]">;

const History = async ({ params, searchParams }: Props) => {
  const { customerId } = await params;
  const { at } = await searchParams;
  const app = (await bounda()).as(await requireStaff());
  const history = await app.queries.customerHistory({ customerId });
  const then =
    typeof at === "string"
      ? await app.queries.customerAsOf({ customerId, at: new Date(at) })
      : undefined;
  return (
    <>
      {then !== undefined && <p>Then: {then === null ? "not a customer yet" : then.plan}</p>}
      <ol>
        {history.map((row) => (
          <li key={row.changeId}>
            {row.changedAt.toISOString()} {row.change} by {row.changedBy}: {row.plan},{" "}
            {row.email ?? "forgotten"}
          </li>
        ))}
      </ol>
      <form action={changePlan.bind(null, customerId, "team")}>
        <button type="submit">Move to team</button>
      </form>
      <form action={forget.bind(null, customerId)}>
        <button type="submit">Delete personal data</button>
      </form>
    </>
  );
};

export default function CustomerPage(props: Props) {
  return (
    <Suspense>
      <History {...props} />
    </Suspense>
  );
}
```

Register a customer, move them to `team`, then delete their data. Both rows are still there, with their
dates, their plans and who made each change, and the email of both reads `forgotten`.

Four things to know before you deploy it:

- **It needs a process that stays up**, such as `next start` in a container. On serverless functions,
  leave out `app.start()` and [run the background work from a
  timer](/guides/serving-requests/#where-the-background-work-runs).
- **Next.js ends the process** once its requests are done. Background work it cuts short runs again at the
  next start, as [after a crash](/concepts/delivery-guarantees/).
- **Next.js logs the message and stack of what your code throws**, and a message can quote personal
  data. Catch it and log [`errorFields`](/guides/serving-requests/#a-whole-host) instead.
- **In development**, run `npx bounda generate --watch` beside `next dev`, and restart `next dev` after
  you change a file under `app/domain` or `app/read`: the running app keeps the ones it started with.

## In React Router

React Router has [its own package](/guides/react-router/), which starts the app and generates the types
for you. A new project comes with it, and with `bounda.config.ts` and `.env`:

```bash
npm create bounda@latest shop -- --framework react-router --database postgresql
```

To add it to an app you have, [set it up](/guides/react-router/#set-it-up) first, with
`@bounda-dev/postgresql` in place of `@bounda-dev/sqlite`, and the `bounda.config.ts` and `.env` above.

Then the files of the first two sections go in `app/`, and two routes use them:

```ts
// app/routes.ts
import { index, type RouteConfig, route } from "@react-router/dev/routes";

export default [
  index("routes/home.tsx"),
  route("customers", "routes/customers.tsx"),
  route("customers/:customerId", "routes/customer.tsx"),
] satisfies RouteConfig;
```

```ts
// app/session.server.ts
// Your authentication: the id of the signed-in member of staff, or a thrown response without one.
export const requireStaff = async (_request: Request) => "staff-7";
```

The [middleware](/guides/react-router/#who-makes-a-request) in `app/root.tsx` asks who is there, once
for every request:

```tsx
export const middleware: Route.MiddlewareFunction[] = [
  boundaMiddleware({ actor: ({ request }) => requireStaff(request) }),
];
```

```tsx
// app/routes/customers.tsx
import { bounda, failure } from "@bounda-dev/react-router/app";
import { Form, redirect } from "react-router";
import type { Route } from "./+types/customers";

export const action = async ({ request, context }: Route.ActionArgs) => {
  const form = await request.formData();
  const customerId = crypto.randomUUID();
  try {
    await context.get(bounda).commands.registerCustomer({
      customerId,
      email: String(form.get("email")),
      plan: "free",
    });
  } catch (error) {
    return failure(error);
  }
  return redirect(`/customers/${customerId}`);
};

export default function Customers({ actionData }: Route.ComponentProps) {
  return (
    <Form method="post">
      <input name="email" type="email" aria-label="Email" required />
      <button type="submit">Register</button>
      {actionData && <p>{actionData.error}</p>}
    </Form>
  );
}
```

```tsx
// app/routes/customer.tsx
import { bounda, failure } from "@bounda-dev/react-router/app";
import { Form } from "react-router";
import type { Route } from "./+types/customer";

export const loader = async ({ request, params, context }: Route.LoaderArgs) => {
  const { customerId } = params;
  const { queries } = context.get(bounda);
  const at = new URL(request.url).searchParams.get("at");
  return {
    history: await queries.customerHistory({ customerId }),
    then:
      at === null ? undefined : await queries.customerAsOf({ customerId, at: new Date(at) }),
  };
};

export const action = async ({ request, params, context }: Route.ActionArgs) => {
  const { customerId } = params;
  const app = context.get(bounda);
  const form = await request.formData();
  try {
    if (form.get("intent") === "forget") await app.forget(customerId);
    else await app.commands.changePlan({ customerId, plan: "team" });
  } catch (error) {
    return failure(error);
  }
  return null;
};

export default function Customer({ loaderData, actionData }: Route.ComponentProps) {
  const { history, then } = loaderData;
  return (
    <>
      {then !== undefined && <p>Then: {then === null ? "not a customer yet" : then.plan}</p>}
      <ol>
        {history.map((row) => (
          <li key={row.changeId}>
            {row.changedAt.toISOString()} {row.change} by {row.changedBy}: {row.plan},{" "}
            {row.email ?? "forgotten"}
          </li>
        ))}
      </ol>
      <Form method="post">
        <button type="submit">Move to team</button>
        <button type="submit" name="intent" value="forget">
          Delete personal data
        </button>
      </Form>
      {actionData && <p>{actionData.error}</p>}
    </>
  );
}
```

It behaves as the one above. [Hosting it](/guides/react-router-hosting/) says how it runs in production.

## What deleting reaches

`forget` destroys the person's key in one transaction, and records that it did as one more event. From
then on:

| Where the data was | What is left |
| --- | --- |
| The events, however old | The event, its date and its other fields. The personal ones read as `null` |
| The history table, and any other column marked `personal()` | The same, with nothing for you to write. A column you keep [in the clear](/personal-data/read-models/#in-the-clear), to sort by it, is yours to empty, and stays in old backups |
| A backup taken before | The key is in it, so it can still be opened with your other keys until you delete it. Restored, the app [deletes the person again](/personal-data/restores/) before it serves anything |
| What a law has you keep, such as invoices | It stays until its time is up, if you [declare it](/personal-data/categories/) |

A person can also ask for [a copy of their data](/personal-data/exporting/), to [correct
it](/personal-data/correcting/) or to [stop its use](/personal-data/restricting/).

## What it does not do

- **It does not watch the tables you have.** The history holds the changes that go through commands, from
  the day you use them. Start with the part of the app that has to be explained; the rest can stay as it
  is, in the same PostgreSQL.
- **The person's id stays**, in the events and in who made each change. Use a random one, never an email.
- **It does not reach what you copied elsewhere**: your logs, or a field you marked `notPersonal`. A
  service you send data to is [told to erase it](/personal-data/recipients/) once you declare it.
- **It does not make you compliant.** Whether you must delete, and what you may keep, is yours to decide:
  [the GDPR, article by article](/reference/gdpr/) says what Bounda answers and what it leaves to you.

Bounda is 0.x: [what is not there yet](/reference/limitations/) is worth reading before you rely on it.
