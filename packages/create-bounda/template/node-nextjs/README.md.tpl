# {{name}}

An event-sourced app on [Bounda](https://bounda.dev) inside a Next.js app. One `order` aggregate,
one read model, a test, and a page that lists orders and places them from a Server Action.

```bash
{{installCommand}}  # also runs bounda generate and next typegen (prepare)
{{testCommand}}  # the domain on an in-memory adapter
{{#postgresql}}
docker compose up --wait  # PostgreSQL, with the three databases the app needs
{{/postgresql}}
{{devCommand}}  # http://localhost:3000
{{buildCommand}} && {{startCommand}}
```

{{#postgresql}}
## The databases

The app keeps its data in three PostgreSQL databases: `{{name}}`, `{{name}}_keys` for the tenant's
key and `{{name}}_ledger` for the forget ledger. `docker compose up --wait` starts a server that has
the three, for development, and `.env` already holds their addresses. `docker compose down` stops
it, and with `--volumes` deletes its data, to start over.

To use a server of your own instead, create the three there and write their addresses in `.env`.

{{/postgresql}}
## Where things go

```
app/                        the routes of Next.js, and nothing else
  page.tsx                  a page that queries
  order-form.tsx            a form that shows why an order was refused
  actions.ts                the Server Action that dispatches
{{#postgresql}}
  api/bounda/route.ts       what Vercel calls when something is due
{{/postgresql}}
domain/order/               the order aggregate
  order-placed.ts           an event: payload and begin, which opens the order
  commands/place-order.ts   a command: payload and handler
read/orders/                a read model
  view.ts                   its fields
  projections/order/order-placed.ts   projects the order's OrderPlaced
  queries/list-orders.ts
lib/bounda.ts               the client that pages and actions call
next.config.ts              wrapped in withBounda
bounda.config.ts            storage, where it keeps the data, and ports
{{#postgresql}}
vercel.json                 has Vercel call that route, and says where the app runs
compose.yaml                PostgreSQL for development
{{/postgresql}}
tests/orders.test.ts        the app on an in-memory adapter
```

`withBounda` generates the types when `next dev` or `next build` starts, and `next dev` again after
every change under `domain/` and `read/`, which the next request sees. The app starts with the
server, so what was pending when it stopped goes on without a visit.

What a call to `bounda` throws unexpectedly reaches the production log without its message, which
may quote personal data. What your own code throws in a page or an action, Next.js logs whole. The
[package's README](https://github.com/bounda-dev/bounda/tree/main/packages/nextjs) has the details;
the [project layout guide](https://docs.bounda.dev/guides/project-layout/) covers every kind of
module, and writes `domain/` and `read/` as `app/domain/` and `app/read/`.

`.bounda/`, `+types/`, `.next/` and `next-env.d.ts` are generated; they stay out of git.

`bounda.config.ts` keeps the tenant's key and the [forget
ledger](https://docs.bounda.dev/personal-data/forget-ledger/), the record of whom the app
forgot, apart from the database: a restored backup of the database forgets again whoever it
brings back. Back each up apart, as [backups and restores](https://docs.bounda.dev/guides/backups/)
says.

`bounda.config.ts` keeps the data in `"eu"`: change `location` to the jurisdiction your databases
run in before you deploy. See [data location](https://docs.bounda.dev/personal-data/transfers/).
{{#postgresql}}

## Deploy to Vercel

Vercel keeps no server up between requests. `vercel.json` and `app/api/bounda/route.ts` have it wake
the app when something is due, such as a scheduled command, with or without visits. On a server of
your own they do nothing. Before the first deploy:

1. **Create the three databases**, in the jurisdiction `location` says. On Neon, give each a project
   of its own: [a restore there](https://neon.com/docs/introduction/branch-restore) takes back every
   database of a branch, and the ledger would no longer say whom to forget again.
2. **Say where the functions run**, beside the databases, in `regions` of `vercel.json`. They open
   the personal data there, so it changes together with `location`: `fra1` is Frankfurt, in `"eu"`.
3. **Set four variables** in the project's settings on Vercel: `DATABASE_URL`, `TENANT_KEYS_URL`,
   `FORGET_LEDGER_URL` and `BOUNDA_MASTER_KEY`. Generate a master key for production with
   `openssl rand -base64 32`, and keep a copy somewhere safe: without it, nobody can read the
   personal data again.
4. **Set them for Production alone.** A preview that has them works on the production data, with code
   nobody has merged. To use previews, give them databases and a master key of their own.

Then import the repository on Vercel, or run `vercel --prod`. The first request creates the tables.

`.env` is for development, and `.vercelignore` keeps it, and any other `.env*`, out of what `vercel`
uploads. If you build on your computer with `vercel build`, move them away first: the build packs
them into the functions.

The [package's README](https://github.com/bounda-dev/bounda/tree/main/packages/nextjs#on-vercel)
says what else to know there.
{{/postgresql}}
