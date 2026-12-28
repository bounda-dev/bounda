---
title: Testing with old events
description: Seed a test app with the events an older version of your code stored, and check what today's code makes of them.
---

An [upcaster](/guides/changing-events/) acts on events stored long ago, which a test cannot get by
running today's commands. Give `createTestApp` those events as `events`, as the version of the code
that stored them wrote them. They are written to the store before the app boots:

```ts
import { createTestApp, type SeededEvent } from "@bounda-dev/core/testing";

it("reads an order stored before prices had a currency", async () => {
  const history: readonly SeededEvent[] = [
    {
      aggregateType: "order",
      aggregateId: ORDER,
      type: "OrderPlaced",
      schemaVersion: 1,
      payload: { customerId: "ada", lines: [{ sku: "keyboard", quantity: 1, price: 120 }] },
    },
  ];
  const { app } = await createTestApp({ registry, events: history });
  await app.runUntilIdle();

  expect(await app.queries.getOrderSummary({ orderId: ORDER })).toMatchObject({ currency: "EUR" });
  await app.stop();
});
```

The app upcasts them as it would any stored event, so a command, a projection or a policy sees the
current shape. The test covers the whole chain of upcasters, and what the app does with the result.

History you wrote is history you remembered. To test against what the store really holds, capture
redacted samples of it and check them with `checkStoredSamples`: see [guarding what the store
holds](/guides/guarding-the-store/). To test the history one failure depended on, [capture that
failure](/guides/reproducing-a-failure/).

## What a seed says

| Field | What it is | Without it |
|---|---|---|
| `aggregateType` | Any name the aggregate had: the current one, a [former one](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process), or a retired aggregate's | Required |
| `aggregateId` | The stream's id | Required |
| `type` | A type the aggregate reads, or one it [retired](/guides/retiring-events/#retiring-an-event-type) | Required |
| `payload` | What that version stored | Required |
| `schemaVersion` | The version of its schema | 1 |
| `timestamp` | When it was stored. Give it when the upcaster reads it | The clock's start |
| `metadata` | The rest of the event's metadata, such as its `actor` | The ids are the event's own |
| `begins` | `true` when the event's module exported `begin` in the version that stored it | `false` |
| `marks`, `person` | [The personal data in it](#personal-data-in-old-history) | Stored in the clear, naming nobody |

- A seed is stored under the identity of its aggregate's lineage, as the code that wrote it stored
  it, and read under the name the aggregate has now.
- Each stream's versions follow one another in the order you give, from where the store stands.
- Seeds get the ids `seed-1`, `seed-2` and so on. The app's own start at `id-1`, or past the last
  `id-<n>` the store holds.

### Booting again over the same store

Seeds are written once per store. A later `createTestApp` over the same adapter appends none again,
so a [test that boots twice](/guides/testing/#several-test-apps-over-one-database) passes the same
`events` both times, or none the second. One that passes other seeds refuses to boot.

### What refuses to boot

A seed that no version of the code could have stored, or that today's code would refuse in the
store:

- an aggregate or a process the registry does not have;
- a `schemaVersion` that is not a positive integer;
- a `schemaVersion` above the one the code reads, as for an event newer code wrote;
- `marks` that no schema could have given, or that name nobody;
- a `person` without `marks`;
- on a process's stream, a type that is no lifecycle event of a process, or one that carries the state
  with no object as `state`;
- a retired type that opened its stream, with `begins: true`, as the deploy that retired it would
  refuse it.

## Personal data in old history

A seed is stored as the version that wrote it stored it, personal data included. Give `marks`, what
that version's payload schema marked:

```ts
const history: readonly SeededEvent[] = [
  {
    aggregateType: "invoice",
    aggregateId: INVOICE,
    type: "InvoiceSent",
    payload: { payerId: "ada", amount: 120 },
    marks: { person: "payerId", fields: ["amount"], categories: { amount: "invoices" } },
  },
];
```

- The fields the marks name are stored sealed, for the person they name: the value of their `person`
  field, or else the stream's id.
- The app finds those marks recorded, as that version's start recorded them.
- `person`, beside `marks`, states whom the event names. It must be the one the marks name, or the
  app refuses to boot.

### A seed without marks

It is history written before its schema marked anything. Its fields stay in the clear and it names
nobody, until the [backfill walk](/personal-data/marking-later/) seals them under today's marks.

- The walk runs in the background, so call `await app.runUntilIdle()` before you assert what a
  `forget` left of such a seed.
- A retired type has no marks today, so one of its seeds without `marks` keeps its fields in the
  clear for good.

## A process's instances in old history

To test an instance of a process that an earlier version left, its
[state](/guides/stored-state/#a-processs-state) in an older shape, seed its stream the same way. The
stream is `process:<aggregate>.<process>`, its `aggregateId` is the instance's id, and its events are
the lifecycle events the runtime wrote for it:

```ts
const history: readonly SeededEvent[] = [
  {
    aggregateType: "process:order.orderPayment",
    aggregateId: ORDER,
    type: "ProcessStarted",
    schemaVersion: 1,
    payload: {
      state: { reminderCount: 2, nextReminder: null, paymentDeadline: null, paidAt: null },
      eventId: "placed",
      timeoutAt: "2026-01-04T00:00:00.000Z",
    },
  },
];
```

- `aggregateType` names the aggregate and the process by any name each had: current,
  [former](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process), or a
  [retired](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process) process's. The seed is
  stored under the identity of their lineage, and read under the names they have now.
- `ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and `ProcessTimedOut` carry the state
  as `state`. Their `schemaVersion` is any up to the one `state.upcast.ts` reaches, and any at all
  for a retired process. The app loads the state through the upcasters, as any stored state.
- The other lifecycle events are in version 1, and none `begins`.
- `marks` name fields of the state. They are stored sealed for the person the state names: the value of
  its `person` field or, when the marks name none, the instance's id while a field they mark holds a
  value. A state that holds nothing personal yet may name nobody. The app finds the marks recorded, as
  for an event.
- A retired process's seed without `marks` records that its state marked nothing.
- The seed writes the stream alone. A seeded instance waits for its deadlines and its timeout only
  from its next step on, which schedules them, as any step does.
