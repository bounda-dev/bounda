---
title: Marking fields
description: Say which fields of an event, a command or a process hold personal data, whose it is, and which fields hold none.
---

Marking is how the runtime knows what to seal and whose key to seal it with. An event's `payload`
receives `personal` and `person` next to `z`:

```ts
// app/domain/customer/customer-registered.ts
import type { Event } from "./+types/customer-registered";

export const payload = ({ z, personal }: Event.PayloadArgs) =>
  z.object({ email: personal(z.email()), plan: z.enum(["free", "pro"]) });

export const begin = ({ event }: Event.BeginArgs) => ({
  email: event.payload.email,
  plan: event.payload.plan,
});
```

`personal(schema)` takes any schema: a string, a number, a whole object or an array, which is
encrypted as one value. It marks a top-level field of the payload; a mark deeper down is never read
and fails the [check](#fields-that-hold-no-personal-data), so mark the field that holds the nested
object. Here the person is the aggregate itself: the key
is the customer's id. When the event belongs to another aggregate, `person` names the field that
identifies them:

```ts
// app/domain/order/order-placed.ts
import type { Event } from "./+types/order-placed";

export const payload = ({ z, personal, person, notPersonal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    lines: notPersonal(z.array(z.object({ sku: z.string(), quantity: z.int().positive() }))),
    deliveryNote: personal(z.string()).optional(),
  });
```

An event names at most one person.

## Whose id it is

A person is an id, and nothing else. Their keys, their export, their restrictions and their forgetting
all go by it, whichever aggregate or field it came from. Two rules follow.

**One id, one person, across the whole app.** A `customer` whose id is `42` and a `driver` whose id is
`42` are the same person to Bounda: exporting one hands over the data of both, and forgetting one
erases both. That is what you want when they are one person, as a customer and their loyalty account
are. When they are not, their ids must differ:

- give each a random id, such as a UUID;
- or put the kind in it, `customer-42` and `driver-42`, when the numbers come from a table of their
  own.

Nothing refuses a shared id, since the runtime cannot tell which of the two you meant.

**The id says nothing about them.** It is not sealed, and it [outlives their
forgetting](/reference/limitations/#a-persons-id-after-a-forgetting). Never use an email address, a
phone number, a name or a national id number.

## Fields that hold no personal data

A field nobody marks may be personal data nobody looked at, so a field that holds none says so
with `notPersonal`, next to `personal` and `person` in the same arguments:

```ts
export const payload = ({ z, person, personal, notPersonal }: Event.PayloadArgs) =>
  z.object({
    customerId: person(z.string()),
    sku: notPersonal(z.string()),
    quantity: z.int().positive(),
    deliveryNote: personal(z.string()).optional(),
  });
```

`notPersonal` changes nothing at rest: the field is stored as it comes, and validates and reads as
its schema says. It records a decision, which the [record of processing
activities](/personal-data/processing-record/) lists for whoever reviews it. It works where
`personal` does, on a top-level field of an event's or a command's payload or of a process's state,
a whole object or array included, and a read-model column takes `.notPersonal()`. A field holds one
mark: `personal`, `person` or `notPersonal` on a schema that already carries another throws
`ConfigurationError`, and `.notPersonal()` comes only on a column `.personal()` and `.person()` left
unmarked.

Every field that can hold text needs one of the three: a string that is not one of a set of
literals, a template literal, `unknown` or `any`, or an object, array, record, map, set, tuple or
union that can contain one, keys of a record included. A number, a boolean, a date, a literal or an
enum cannot carry text, so they need none; `instant()` and `deadline()` in a process's state hold a
moment and need none either. In a read model every `f.string()` column needs one, whatever its
projections write, since the column holds any text the database is given, and an `f.json<T>()`
column once `T` can hold text. A query's payload needs none: a query is never stored.

The check is the compiler's: `.bounda/types.ts` fails to compile at `<Aggregate>Classification`
or `<ReadModel>Classification` while one is missing, with a message naming each field, such as
`order.OrderPlaced: field note can hold text; mark it personal(), person() or notPersonal()`. It
fails the same way on text no mark can reach: a payload or a state that is not an object, or an
object that keeps keys it does not declare (`z.looseObject`, `.catchall()`, wrapped or nested
too), since a mark sits on a declared top-level field. And it fails on a mark that would never be
read, leaving its data in the clear or its person unnamed: a mark is read only on a top-level field
of a `z.object` nothing wraps, and only the first one its field's `.optional()`, `.nullable()`,
`.default()`, `.transform()` or `.pipe()` reach; `.describe()`, `.meta()`, `.refine()`, `.min()`
and the other methods that return the schema they refine keep its mark. So a payload or a state
under `.readonly()`, `.default()`, `.optional()`, `z.lazy()`, a union or `.and()` carries no mark,
and no mark sits inside a field, in an object, an array, a union, `z.lazy()` or `z.preprocess()`:
put it around the whole field, as `personal(z.number().nullable())`. A wrapped payload with neither
mark nor text is fine. The app refuses to start on the same with `ConfigurationError`, for a
project that skipped the type check; that check reads the schemas themselves, so it cannot see the
output of a `.transform()` or the `T` of a JSON column, which only the compiler reads.

The rule is there so personal data is never stored because nobody looked: a field added to a
payload is decided when it is written, personal or not, and the [record of processing
activities](/personal-data/processing-record/) lists every decision.

## In a command's payload

A command is stored too when it waits: dispatched with `delay`, retried by the scheduler after a
failure, or dead-lettered once it gives up. A command that carries personal data marks its payload
the same way, with `personal` and `person` from its own `PayloadArgs`:

```ts
// app/domain/customer/commands/remind-customer.ts
import type { Command } from "./+types/remind-customer";

export const payload = ({ z, personal, notPersonal }: Command.PayloadArgs) =>
  z.object({ customerId: notPersonal(z.string()), email: personal(z.email()) });
```

Wherever the command is stored, the marked fields are encrypted with the key of the person it
names, the aggregate's id or the field marked `person`, and [`forget`](/personal-data/forgetting/)
cancels it. A command dispatched at once is never stored, so the marks change nothing for what it
stores; `person` still says whom it touches, which [restricting their
processing](/personal-data/restricting/) goes by, so a command may mark a `person` field alone. So
may an event: it then names its person as one with personal fields does, for the
[export](/personal-data/exporting/), and is refused with `ValidationError` when that field is
empty. The
handler reads `command.payload.email` as a `string`, never `null`: a command whose person is
forgotten never runs. A query's `PayloadArgs` has no `personal`, since a query is never stored.

A command scheduled before its fields were marked is sealed in place by the
[backfill](/personal-data/marking-later/), and `forget` finds it from then on.

A command stored under a former name or in an older shape, which its
[upcasters](/guides/stored-state/#scheduled-commands) bring up to date when it runs, is judged
in the shape it takes now wherever its personal data counts: its upcasters run over its payload,
opened, and its person's data is what the command's `payload` marks now, with every field a value
sealed for a person feeds, under the category that value's envelope names, a field the values of
several persons feed counting as each one's. So a
[person's export](/personal-data/exporting/) and a tenant's hand it out under its current name and
in its current shape, a [redaction](/personal-data/correcting/) cancels it, or removes its letter,
when a field so judged holds the old value, and the [backfill](/personal-data/marking-later/) rewrites it
in that shape, sealed. Nothing of the person's is left out for want of an answer: where its
upcasters throw, every field it holds in the clear counts as personal, in the shape it was stored
in, as a redaction counts one newer code stored, which an export refuses with `SCHEMA_AHEAD`; and
where they cannot tell which fields a sealed value feeds, it counts as feeding every one.

## In a process's state

A [process](/guides/reacting-to-events/) keeps its state in the lifecycle events of its own
stream, so a state that holds personal data marks it the same way, with `personal` and `person`
from its `StateArgs`:

```ts
// app/domain/signup/processes/onboarding/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.signup.SignupStarted],
  completedBy: [events.signup.SignupConfirmed],
});

export const state = ({ z, deadline, personal, person }: Process.StateArgs) =>
  z.object({
    customerId: person(z.string()).nullable().default(null),
    email: personal(z.email()).nullable().default(null),
    reminder: deadline(),
  });
```

Every lifecycle event that carries the state stores its marked fields encrypted with the key of
the person the state names: the field marked `person`, or, when none is marked, the instance's
id while a personal field holds a value, as an event's aggregate id is. A state learns whose it is
in a later step, so it starts naming nobody: its `personal` and `person` fields default to `null`,
and the app does not start otherwise. While its `person` field is `null` it names nobody, and a
step that sets a personal field with nobody named fails with `ValidationError`, as a terminal
error. A personal field holding `null` holds nothing of theirs and is stored as it is.

Once the person is forgotten, those fields read as `null` and the instance carries on: its
handlers and deadlines run on the rest of the state, and the types say so, `string | null` for
`email` whatever its schema. The schema takes `null` for a personal field too, so a handler may
clear one itself. Only the marked fields are encrypted, never the whole state, which would leave
an instance unable to go on once its person is forgotten.

A step may copy into a field of one [category](/personal-data/categories/) a value of another: into
an invoice's, kept by law, the email the customer gave on consent. As in [a
row](/personal-data/read-models/#copied-from-another-category), that value goes with whichever is
forgotten first, for as long as the state holds it: it reads as `null` in the state and in every copy
of the database, and is restricted when the forgetting kept either. **To keep it for as long as the
field's category, mark the event's field in that category.** A copy is told [by its
text](/reference/limitations/#a-copy-in-someone-elses-row), among what the step read in the state and
in its event. A state holds the copies it took under 0.8.0 and earlier in the field's category alone,
and goes on doing so, since no rebuild fills a process.

The rest follows from the stream: the [export](/personal-data/exporting/) lists the lifecycle
events that name the person, with the fields of the state they carry; while their processing is
[restricted](/personal-data/restricting/), a step of the instance is refused before its handler runs;
and a step that fails has its error text encrypted with the keys of the person its event names,
or else of the one the state names, which covers a deadline. When the event names one person and
the state another, the [dead letter](/guides/dead-letters/#what-a-letter-holds) names both, the
state's as `statePerson`, and its text is encrypted under the keys of each, one inside the other:
the step read the state, and a handler's error may quote it. Forgetting either leaves the text
unreadable, and the export, a restriction and a redaction of either reach the letter. So does
everyone else whose data the step read, as the aggregates the commands it dispatched loaded: the
letter names them in `readPersons` (see [someone else's data](/personal-data/exporting/#someone-elses-data)). A lifecycle
event written before its state marked its fields is sealed in place by the
[backfill](/personal-data/marking-later/), and so is a letter filed before: its text is sealed under the
person the state of its instance named when the step failed too. Where the event that instance is
found by cannot be read, its upcasters or its `correlate` throwing, the letter names no state
person, and the worker logs `the instance of a process letter could not be found; its state's
person is not named`.

A state's [upcasters](/guides/stored-state/#a-processs-state) run on it after it is decrypted,
as an event's do, so one that reads a personal field must take `null` there too: the start
[refuses](/reference/conventions/checks/#an-upcaster-that-cannot-read-null) one it can tell throws on it, under the name
the stored state holds the field by as well, as `email` for an upcaster that makes `contact` of it.
Everything else reads the state in its current shape: the backfill writes it so, the export names
its fields so, and [`redact`](/personal-data/correcting/) takes them by those names, whether the
backfill has reached the state or not, under a key the process had before a
[rename](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process) too. A
[retired](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process) process has no shape of now:
its state is read in the shape it was stored in, by the [marks the store
recorded](/personal-data/marking-later/).

## What the types say

Whoever writes the event, the command handler through `events.customerRegistered({ email })`,
passes what the schema takes: a `string`. Whoever reads it, `begin`, `evolve`, a policy, a
projection, a process, sees `string | null`: the value, or `null` once the person is forgotten, or
once the field is [redacted](/personal-data/correcting/). So does a process handler that
reads a personal field of its own state.
The `null` reaches the state too, so the `begin` above gives the customer an `email` of
`string | null`, and a command handler that reads `state.email` handles the case. A field
marked `.optional()` reads as `string | null | undefined`: absent, or forgotten.

An [upcaster](/guides/changing-events/) runs on the payload after it is decrypted, so one that
reads a personal field of an old shape must take `null` there too: the start
[refuses](/reference/conventions/checks/#an-upcaster-that-cannot-read-null) one it can tell throws on it.
