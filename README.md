<p align="center">
  <a href="https://bounda.dev">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.webp" />
      <img src=".github/assets/hero-light.webp" alt="Bounda: event sourcing without the ceremony. Event sourcing and CQRS for TypeScript." width="100%" />
    </picture>
  </a>
</p>

<h3 align="center">Your data keeps its whole history. Personal data stays sealed inside it.</h3>

<p align="center">
  <a href="https://docs.bounda.dev/getting-started/"><b>Get started</b></a> ·
  <a href="https://docs.bounda.dev">Docs</a> ·
  <a href="https://demo.bounda.dev">Live demo</a> ·
  <a href="https://bounda.dev/blog/">Blog</a> ·
  <a href="https://github.com/bounda-dev/bounda/discussions">Discussions</a>
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@bounda-dev/core"><img src="https://img.shields.io/npm/v/@bounda-dev/core?style=flat&label=npm&color=b07114" alt="npm version" /></a>
  <a href="https://github.com/bounda-dev/bounda/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/bounda-dev/bounda/ci.yml?branch=main&style=flat&label=CI" alt="CI status" /></a>
  <a href="https://dashboard.stryker-mutator.io/reports/github.com/bounda-dev/bounda/main"><img src="https://img.shields.io/endpoint?style=flat&url=https%3A%2F%2Fbadge-api.stryker-mutator.io%2Fgithub.com%2Fbounda-dev%2Fbounda%2Fmain" alt="Mutation score" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache%202.0-b07114?style=flat" alt="License: Apache 2.0" /></a>
</p>

Most apps save the latest state and lose how they got there. Bounda is a TypeScript framework that
stores every change as an event and builds your tables from them. You write small files, every type
is inferred, and it runs on one PostgreSQL or SQLite database, with no broker.

```bash
npm create bounda@latest my-app
```

<p align="center">
  <a href="https://demo.bounda.dev">
    <picture>
      <source media="(prefers-reduced-motion: reduce)" srcset=".github/assets/demo-still.webp" />
      <img src=".github/assets/demo-rewind.webp" alt="A theatre's seats, drawn from its event stream. The stream is rewound from position 235 to 17 and the seats go back to how they were; a note says that nothing was overwritten." width="100%" />
    </picture>
  </a>
</p>

<p align="center">A theatre you can rewind, running on Bounda. <a href="https://demo.bounda.dev"><b>Take a seat in the live demo →</b></a></p>

## What the history gives you

### A production failure becomes a test on your machine

```bash
bounda reproduce 019a0c4e-3c9e-7a1b-9f1e-2b3c4d5e6f70 --output tests/overdrawn.test.ts
```

A handler gave up in production. This captures the events it read and writes a test that fails the
same way, with every value you marked personal replaced.
[How it works →](https://docs.bounda.dev/guides/reproducing-a-failure/)

### New questions get answers from day one

```ts
// app/read/my-orders/projections/order/order-placed.ts
import type { Projection } from "./+types/order-placed";

export const project = async ({ event, table }: Projection.Args) => {
  await table.insert({
    orderId: event.aggregateId,
    customerId: event.payload.customerId,
    status: "placed",
    total: event.payload.total,
  });
};
```

A read model is a table built from events. Add one today and it fills from the first event you ever
stored. Got it wrong? Fix the file and run `bounda rebuild`: no migration script, and the events are
never touched. [Read models →](https://docs.bounda.dev/guides/read-models/)

### Forget a person, keep the history

```ts
// tests/orders.test.ts
await app.forget("ada");
```

Personal fields are encrypted under a key of the person they describe. Forgetting destroys the key:
the order stays, and what Ada wrote on it reads as `null`. A text field that does not say whether it
is personal does not compile. The keys, and the record of who was forgotten, live in two small stores
apart from the database, so an app restored from a backup forgets them again, for as long as you keep
that record. [Personal data →](https://docs.bounda.dev/personal-data/)

### Deadlines, without a cron job or a queue

```ts
// app/domain/order/processes/order-lifecycle/at-payment-deadline.ts
import type { Process } from "./+types/at-payment-deadline";

export const handler = async ({ aggregateId, commands }: Process.DeadlineArgs) => {
  await commands.cancelOrder({ orderId: aggregateId, reason: "not paid in time" });
  return { paymentDeadline: null };
};
```

A workflow of several steps is a process with its own state and deadlines. The wait is a row in your
database, so it outlives a deploy. [Processes →](https://docs.bounda.dev/guides/processes/)

## A feature is a few small files

A command decides, and the event it returns becomes the state. This is the one a new project starts
with:

```ts
// app/domain/order/commands/place-order.ts
import type { Command } from "./+types/place-order";

export const payload = ({ z, person, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    orderId: notPersonal(z.uuid()),
    customerId: person(z.string().min(1)),
    total: z.number().positive(),
    deliveryNote: personal(z.string().min(1), { category: "delivery" }).optional(),
  });

export const rejections = ({ command }: Command.RejectionsArgs) => ({
  AlreadyPlaced: `Order ${command.aggregateId} was already placed`,
});

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.status !== undefined) return reject("AlreadyPlaced");
  const { customerId, total, deliveryNote } = command.payload;
  return [events.orderPlaced({ customerId, total, deliveryNote })];
};
```

There is no command bus, repository or registry to keep in sync: the file's place and name are the
declaration. `state` comes from the order's events, `events` offers only this aggregate's, and
`reject` only the codes above. Change a field and the compiler points at every place that breaks.
[Build the whole slice in fifteen minutes →](https://docs.bounda.dev/getting-started/)

## Runs where your app runs

| Where | What you can use |
|---|---|
| **Database** | [PostgreSQL](https://docs.bounda.dev/adapters/postgresql/) · [SQLite and libSQL](https://docs.bounda.dev/adapters/sqlite/) · [Cloudflare Durable Objects](https://docs.bounda.dev/adapters/cloudflare/), one per tenant |
| **Runtime** | Node.js · [Bun](https://docs.bounda.dev/guides/deployment/#on-bun) · Cloudflare Workers |
| **Web** | [React Router](https://docs.bounda.dev/guides/react-router/), with its own integration · [Next.js](https://docs.bounda.dev/guides/history-and-erasure/#in-nextjs), connected by hand · [any server](https://docs.bounda.dev/guides/serving-requests/) |
| **Observability** | [OpenTelemetry](https://docs.bounda.dev/reference/observability/) spans and metrics |
| **Coding agents** | The docs of the version you installed ship inside `@bounda-dev/core`, and a new project's `AGENTS.md` points there |

Or start on Cloudflare in one click:
[Deploy to Cloudflare](https://deploy.workers.cloudflare.com/?url=https://github.com/bounda-dev/bounda-cloudflare-template).

## Is it for you?

**Yes**, if what happened matters as much as how things stand: orders, payments, bookings, claims,
anything somebody will ask you to explain.

**Not yet**, if you need an API that no longer changes. Bounda is 0.x: a minor version can break
something, and the changelog says what to change. [How Bounda runs](https://docs.bounda.dev/concepts/how-it-runs/)
says how far one database goes, and [what is not there yet](https://docs.bounda.dev/reference/limitations/)
is one honest list.

**No**, if your app only stores and shows forms. A table is enough.

## Join in

- **Try it**: [getting started](https://docs.bounda.dev/getting-started/), or read a whole app:
  [`storefront`](examples/storefront) on Node and SQLite, [`onboarding`](examples/onboarding) on
  React Router.
- **Ask** in [Discussions](https://github.com/bounda-dev/bounda/discussions), or
  [open an issue](https://github.com/bounda-dev/bounda/issues) when something breaks.
- **Contribute**: [CONTRIBUTING.md](CONTRIBUTING.md) says how to set the repository up and how to
  report a security problem in private.
- **Star the repository** if you want more people to find it. It helps.

[Apache 2.0](LICENSE), all of it.
