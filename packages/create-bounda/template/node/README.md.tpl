# {{name}}

An event-sourced app on [Bounda](https://bounda.dev). One `order` aggregate, one read model, a
test, and the generator that keeps the types in sync with your files.

```bash
{{installCommand}}  # also runs bounda generate (prepare)
{{testCommand}}
{{#postgresql}}
docker compose up --wait  # PostgreSQL, with the three databases the app needs
{{/postgresql}}
{{startCommand}}  # boots the app and places an order
{{devCommand}}  # regenerates types while you edit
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
app/domain/order/           the order aggregate
  order-placed.ts           an event: payload and begin, which opens the order
  commands/place-order.ts   a command: payload and handler
app/read/orders/            a read model
  view.ts                   its fields
  projections/order/order-placed.ts   projects the order's OrderPlaced
  queries/list-orders.ts
bounda.config.ts            storage, where it keeps the data, and ports
{{#postgresql}}
compose.yaml                PostgreSQL for development
{{/postgresql}}
src/main.ts                 boots the app, places an order and lists it
tests/orders.test.ts        the app on an in-memory adapter
```

Add a file, run `{{generateCommand}}`, import its `+types` and you have the argument types. The
[project layout guide](https://docs.bounda.dev/guides/project-layout/) covers every kind of module.

`.bounda/` and `+types/` are generated; they stay out of git.

`bounda.config.ts` keeps the tenant's key and the [forget
ledger](https://docs.bounda.dev/personal-data/forget-ledger/), the record of whom the app
forgot, apart from the database: a restored backup of the database forgets again whoever it
brings back. Back each up apart, as [backups and restores](https://docs.bounda.dev/guides/backups/)
says.

`bounda.config.ts` keeps the data in `"eu"`: change `location` to the jurisdiction your databases
run in before you deploy. See [data location](https://docs.bounda.dev/personal-data/transfers/).
