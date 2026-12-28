---
title: Read model files
description: "The files of a read model, one entry each: what they export and what is refused."
---

These files go under `app/read/<read-model>/`. A read model cannot be named like an aggregate, nor
`test`, whose generated types would meet Bounda's.

Where an entry says that the start refuses, the app throws a `ConfigurationError` when it is created.

## View

**`view.ts`**, required. See [read models](/guides/read-models/).

```ts
// app/read/order-summary/view.ts
import type { View } from "./+types/view";

export const fields = ({ f }: View.FieldsArgs) => ({
  orderId: f.string().primaryKey().notPersonal(),
  customerId: f.string().index().notPersonal(),
  total: f.number(),
});
```

| Export | | What it is |
| --- | --- | --- |
| `fields` | required | The columns of its table |
| `holdsPersonalData` | optional | `false` states that it keeps nothing of anyone's data, though it projects events with personal fields |

Three marks say whose data a column holds:

| Mark | The column holds |
| --- | --- |
| `.person()` | The id of the person the row is about. One column at most |
| `.personal()` | That person's data, sealed. With `{ clear: true }`, in the clear |
| `.notPersonal()` | Nothing of anyone's |

### Personal data in a view

Each of these does not compile, at `<ReadModel>Forgetting` or `<ReadModel>Classification` in
`.bounda/types.ts`, which say what to add. The start refuses them too, and so does
`rebuildReadModel`, but for an unmarked `json` column, which only the compiler can tell holds text. See [personal data in read models](/personal-data/read-models/).

| The view | Is refused when |
| --- | --- |
| Has a `string` column, or a `json` one whose value can hold text | The column is marked neither `.personal()`, `.person()` nor `.notPersonal()` |
| Marks a field `.personal()` | It marks none `.person()` |
| Marks a field `.person()` | It marks two |
| Projects an event with a field marked `personal` | It marks no field `.person()` and does not export `holdsPersonalData = false` |
| Exports `holdsPersonalData = false` | It marks a field |
| Keeps a field in the clear, with `.personal({ clear: true })` | It has no projection of [`PersonalDataForgotten`](#projection-of-the-runtimes-events) |
| Marks a field `.person()` and none `.personal()`, and projects an event with a field marked `personal` | It has no projection of `PersonalDataForgotten` |

So a view that keeps, say, an email in the clear marks it `.personal({ clear: true })`, marks the column
with the person's id `.person()`, and comes with `projections/bounda/personal-data-forgotten.ts`.

The start alone refuses a view that seals its primary key, and one with a field named like the
columns the runtime keeps beside personal ones, ending in `__key`, `__index` or `__from`.

## Projection

**`projections/<aggregate>/<event>.ts`**, in a folder named after the aggregate whose event it is. See
[projections](/guides/read-models/#projections).

```ts
// app/read/order-summary/projections/order/order-placed.ts
import type { Projection } from "./+types/order-placed";

export const project = async ({ event, table }: Projection.Args) => {
  const { customerId, total } = event.payload;
  await table.upsert({ orderId: event.aggregateId, customerId, total });
};
```

| Export | | What it is |
| --- | --- | --- |
| `project` | required | What it writes for the event |
| `on` | optional | The event types it projects, as they are named now, in place of the one the file is named after. A string or an array, as a [literal](/reference/conventions/#values-written-as-literals) |

**`bounda generate` and the start refuse**:

- an event the aggregate does not have, or that it retired;
- an `on` that names no event, one event twice, or a name an event had before. The message says the
  name it has now;
- an `on` that names an event merged into another, and a file named after one that exports no `on`;
- two projections of one read model that export no `on` and are named after two names of one event:
  `order-created.ts` next to `order-placed.ts`, once `OrderCreated` is in the `formerly` of
  `OrderPlaced`. Each event would be projected twice. An `on` does that on purpose.

**`bounda generate` refuses**:

- a projection that is not in a folder, or whose folder is named after no aggregate, a retired one, or
  a name an aggregate had before;
- a projection that is a directory;
- an `on` that is not a [literal](/reference/conventions/#values-written-as-literals), and
  `export *`, which hides it.

A projection that exports no `on` and whose name gives no event gets a
[warning](/reference/conventions/checks/#what-the-generator-warns-about), and the start refuses it.

## Projection of the runtime's events

**`projections/bounda/<event>.ts`**. Each exports `project`, and `on` as any projection.

| File | When it runs |
| --- | --- |
| `personal-data-forgotten.ts` | A person was forgotten. [Some views need it](#personal-data-in-a-view) |
| `personal-data-redacted.ts` | Something of a person's was [corrected](/personal-data/correcting/) |
| `processing-restricted.ts` | Processing a person's data was restricted |
| `processing-restriction-lift-announced.ts` | The restriction will be lifted |
| `processing-restriction-lifted.ts` | It was |

A view that needs a projection of `PersonalDataForgotten` has it when a projection of
`projections/bounda/` is handed that event, by its file's name or by its `on`. So
`personal-data-forgotten.ts` does not count when its `on` leaves the event out.

**`bounda generate` refuses** a name that is no event of the runtime's.

## Query

**`queries/<query>.ts`**. See [queries](/guides/read-models/#queries).

```ts
// app/read/order-summary/queries/get-order.ts
import type { Query } from "./+types/get-order";

export const payload = ({ z }: Query.PayloadArgs) => z.object({ orderId: z.uuid() });

export const repository = ({ table, orderId }: Query.RepositoryArgs) => table.findOne({ orderId });

export const handler = ({ repositoryData }: Query.HandlerArgs) => repositoryData;
```

| Export | | What it is |
| --- | --- | --- |
| `payload` | optional | The schema of what it is asked with |
| `repository` | optional | What it reads from the table |
| `handler` | required | What it answers |

**`bounda generate` refuses** a query that is a directory, and two queries with the same key anywhere
in the app, since `app.queries` is one namespace.

**The start refuses** an export that is not a function.

## Ports

**`<port>.ts`** and **`infrastructure/<port>/<implementation>.ts`**, as [in an
aggregate](/reference/conventions/aggregate/#port): they export the same and the same is refused. Three
things differ:

- only a query's `handler` receives them;
- a read model has no events to share a name with;
- the names a port cannot take are `view`, `query`, `repositoryData`, `table`, `queries` and `actor`.
