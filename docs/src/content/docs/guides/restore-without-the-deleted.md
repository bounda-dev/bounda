---
title: Restore a Postgres backup without bringing back deleted customers
description: Customers you deleted under GDPR come back when you restore a Postgres backup. How to prevent it in Node.js, with a working example you can restore yourself.
---

You deleted a customer under GDPR. Weeks later something breaks, you restore last night's or last
month's Postgres backup, and the customer is back. Nothing in the database says they should not be: the
record that you deleted them was in the database the backup replaced.

The way out is to **keep the list of who was deleted outside that database, and to delete them again
before anyone reads the restored copy**. Bounda, a TypeScript framework for Node.js, does both by itself:
you restore with `pg_restore`, start the app, and whoever was deleted since the backup is deleted again
before the first query is answered.

This page builds a small app, deletes a customer, restores a backup from before, and looks for them.

## What it takes

Whatever you build with, four things have to hold, and each one missed brings somebody back:

| | Without it | In Bounda |
| --- | --- | --- |
| The list is in another database, with its own backups | The restore takes the list back too | The [forget ledger](/personal-data/forget-ledger/), which an app with personal data does not start without |
| A deletion is on the list before it happens | A crash between the two leaves a deletion nobody will repeat | `forget` writes there first. If it cannot, it fails and deletes nothing |
| The list is applied before the app answers anything | The customer is back for a while, and may get an email | The start waits for it. If the list cannot be read, the app does not start |
| The list outlives your oldest backup | An older backup brings back whoever left the list | Entries stay until [you set for how long](/personal-data/ledger-upkeep/#keeping-the-ledger-short) |

The list holds ids and dates, never a name or an email.

## Start from a project

```bash
npm create bounda@latest shop -- --runtime node --framework none --database postgresql
```

It asks for three databases, and that is what makes the restore safe:

| Variable in `.env` | Holds | In a restore |
| --- | --- | --- |
| `DATABASE_URL` | Your data, the personal part encrypted under a key for each customer | Goes back |
| `FORGET_LEDGER_URL` | The list of who was deleted | Stays as it is |
| `TENANT_KEYS_URL` | A key that the customers' keys need to open | Stays as it is |

Create the three on your server, and set their addresses in `.env`:

```bash
createdb shop && createdb shop_ledger && createdb shop_keys
```

One server is enough to try it. In production, see [where to put them](#before-you-need-it).

## A customer, and what is personal

One file says what a registration holds, and marks what is personal:

```ts
// app/domain/customer/customer-registered.ts
import type { Event } from "./+types/customer-registered";

export const payload = ({ z, personal, notPersonal }: Event.PayloadArgs) =>
  z.object({
    email: personal(z.string(), { category: "contact" }),
    plan: notPersonal(z.string()),
  });

export const begin = ({ event }: Event.BeginArgs) => ({ plan: event.payload.plan });
```

```ts
// app/domain/customer/commands/register-customer.ts
import type { Command } from "./+types/register-customer";

export const payload = ({ z, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({
    customerId: notPersonal(z.uuid()),
    email: personal(z.email(), { category: "contact" }),
    plan: notPersonal(z.enum(["free", "team"])),
  });

export const rejections = () => ({ AlreadyRegistered: "This customer is already registered" });

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.plan !== undefined) return reject("AlreadyRegistered");
  const { email, plan } = command.payload;
  return [events.customerRegistered({ email, plan })];
};
```

The [category](/personal-data/categories/) says what you keep the email for and until when, which is
yours to decide. Add it to `categories` in `bounda.personal-data.ts`:

```ts
contact: {
  basis: "contract",
  retention: "1y", // after the customer's last activity
  purposes: ["Write to the customer about their account"],
  holds: ["identifiers"],
  sources: ["data-subject"],
},
```

And a [read model](/guides/read-models/), the table your app reads:

```ts
// app/read/customers/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  customerId: f.string().primaryKey().person(),
  email: f.string().personal({ category: "contact" }),
  plan: f.string().notPersonal(),
});
```

```ts
// app/read/customers/projections/customer/customer-registered.ts
import type { Projection } from "./+types/customer-registered";

export const project = async ({ event, table }: Projection.Args) => {
  const { email, plan } = event.payload;
  await table.upsert({ customerId: event.aggregateId, email, plan });
};
```

```ts
// app/read/customers/queries/list-customers.ts
import type { Query } from "./+types/list-customers";

export const payload = ({ z }: Query.PayloadArgs) => z.object({});

export const repository = ({ table }: Query.RepositoryArgs) => table.findMany({});

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
```

A script stands in for your app: it starts it, registers whoever you name, and lists the customers.

```ts
// src/customers.ts
import { randomUUID } from "node:crypto";
import { boot } from "@bounda-dev/core/node";

const app = await boot({ signals: false });

const email = process.argv[2];
if (email !== undefined) {
  await app.commands.registerCustomer({ customerId: randomUUID(), email, plan: "free" });
  await app.runUntilIdle();
}
console.table(await app.queries.listCustomers({}));

await app.stop();
```

## Delete a customer, then restore

Register two customers, and take a backup with both in it:

```bash
npm run generate
node src/customers.ts ada@example.com
node src/customers.ts bob@example.com
pg_dump --format custom --file shop.dump postgres://user:password@localhost:5432/shop
```

Ada asks to be deleted. Use the id the list shows for her:

```bash
npx bounda forget a49313de-5b8a-4460-9b90-8ee3b372478a
node src/customers.ts
```

Her row is still there, with `null` for an email: the key that opened it is gone. Now put the backup back,
with nothing of the app running, in a database created anew:

```bash
dropdb shop && createdb shop
pg_restore --single-transaction --dbname postgres://user:password@localhost:5432/shop shop.dump
```

A new database matters: restored over the old one, a table you added since the backup would stay, with
rows from after it.

The data is again as it was before she asked, with the key that opens her email. Start the app on it:

```bash
node src/customers.ts
```

Among what it logs are the restore it found, the deletion it made again, and then the list:

```text
the database went back to an earlier copy; background jobs start over
committed again forgettings the database did not hold {"forgotten":1,"intentions":0}
┌─────────┬────────────────────────────────────────┬───────────────────┬────────┐
│ (index) │ customerId                             │ email             │ plan   │
├─────────┼────────────────────────────────────────┼───────────────────┼────────┤
│ 0       │ '6c4fd6ba-a6a5-40ca-b5d2-90eadbbc38ec' │ 'bob@example.com' │ 'free' │
│ 1       │ 'a49313de-5b8a-4460-9b90-8ee3b372478a' │ null              │ 'free' │
└─────────┴────────────────────────────────────────┴───────────────────┴────────┘
```

Bob came back and Ada's email did not, with no step to remember. Keep these commands in a script, against
three databases of its own, and you have a restore drill to run before you need one.

Try it too with the list out of reach, a wrong port in `FORGET_LEDGER_URL`: the app refuses to start, with
[`FORGET_LEDGER_UNRECONCILED`](/reference/errors/#forget_ledger_unreconciled), rather than answer from a
copy it could not check.

## In your app

Nothing above depends on the script. An app in [React Router](/guides/react-router/) or
[Next.js](/guides/history-and-erasure/#in-nextjs) starts the same way and does the same on a restored
database. In your code, `app.forget(customerId)` is what `bounda forget` runs; [what deleting
reaches](/guides/history-and-erasure/#what-deleting-reaches) says what goes and what stays. Whoever asked
you to [stop using their data](/personal-data/restricting/) since the backup is restricted again too.

## Before you need it

- **Put the list and the keys where a restore of your data cannot reach.** `pg_dump` and `pg_restore` take
  one database, so three on one server are enough for them. A provider's point-in-time recovery usually
  takes back the whole server: with it, keep `FORGET_LEDGER_URL` and `TENANT_KEYS_URL` on another one.
- **Back those two up as well, apart.** Without the keys and `BOUNDA_MASTER_KEY` nobody's email opens, in
  the database or in any backup. Never take all three back to the same moment: the list would lose the same
  deletions as the data.
- **Keep the list longer than your oldest backup.** It keeps everyone unless you set
  [`keepFor`](/personal-data/ledger-upkeep/#keeping-the-ledger-short), such as `"35d"` for backups you keep
  a month.
- **Stop every instance before you restore**, and start them after. Versions after 0.8.0 also [hold when
  the backup lands under a running app](/guides/after-a-restore/#commands-and-pending-work). In 0.8.0 and
  earlier, a command or a pending email could use what it brought back before the app noticed.
- **Start the code that was running**, and [deploy newer code once the copy caught
  up](/guides/backups/#the-code-to-start-on). An older version may not know a kind of data that was
  deleted since, and would leave that deletion for the newer one.
- **Leave personal columns encrypted.** That is the default. One you keep [in the
  clear](/personal-data/read-models/#in-the-clear), to sort by it, is readable in every backup, and in a
  restored one until your own code empties it again.

[Backups and restores](/guides/backups/) has the steps for each engine, and [after a
restore](/guides/after-a-restore/) what the app answers meanwhile and what is guaranteed.

## What it does not do

- **It does not reach the tables you have.** It covers what goes through Bounda. For customers in tables of
  your own, the [four things above](#what-it-takes) are yours to build.
- **It does not erase the backup files.** One taken before a deletion still holds the customer's data and
  key, which open with your other two secrets, until you delete the file. Give backups an end date.
- **It does not bring back what came after the backup.** Changes and customers since then are lost, as in
  any restore.
- **It does not undo what already left.** An email sent after the backup was taken [may be sent
  again](/guides/after-a-restore/#what-runs-again) to a customer nobody deleted.
- **It does not make you compliant.** What you must delete, and how long a backup may live, is yours to
  decide: [the GDPR, article by article](/reference/gdpr/) says what Bounda answers and what it leaves to
  you.

Bounda is 0.x: [what is not there yet](/reference/limitations/) is worth reading before you rely on it.
