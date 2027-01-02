---
title: Correcting a person's data
description: Record the right value, then redact the wrong one out of history for good.
---

A person may ask you to correct data of theirs that is wrong: article 16 of the GDPR, the right to
rectification. Events are never deleted, so a correction takes two steps. `redact` seals the wrong
value for good in the events that hold it, and a new event of your app records the right one.

```ts
const exported = await app.exportPersonalData("c-42");
const wrong = exported.events.flatMap((event) =>
  event.data.email === "ana@old.example"
    ? [{ ...event, fields: ["email"] }]
    : [],
);
await app.redact("c-42", { events: wrong });
await app.commands.correctEmail({ customerId: "c-42", email: "ana@new.example" });
```

`redact` is on every `BoundaClient`, next to `forget`.

**Redact before you append the correction.** A read model may hold the old value inside a longer
text. Done in this order, that copy is never confused with the new value.

## What you pass

`events` lists the events whose fields hold the wrong value, each with:

| Field | What it is |
| --- | --- |
| `aggregateType`, `aggregateId`, `type`, `id` | The event, as the person's [export](/personal-data/exporting/) lists it. An export record spread with `fields` is enough |
| `fields` | The names of the fields to seal, as the export gives them |

You can name an event of:

- any event type of the app, one that marks nothing now included;
- a [retired type](/guides/retiring-events/#retiring-an-event-type), or any type of a [retired
  aggregate](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process);
- a process, a retired one too, when it carries the process's
  [state](/personal-data/marking/#in-a-processs-state): `ProcessStarted`, `ProcessHandled`,
  `ProcessDeadlineReached` and `ProcessTimedOut`, of the stream `process:<aggregate>.<process>`. Its
  fields are the state's.

The types offer the fields each event marks `personal`, and take any other name too: a field no
longer marked may still hold the person's data, sealed under earlier marks.

## What it does with each field

It depends on what the stored event holds:

| The event holds the field | `redact` |
| --- | --- |
| Sealed for the person | Seals it for good |
| In the clear, and its type marks it now | Seals it for good, as the [backfill](/personal-data/marking-later/) would have sealed it |
| In the clear, of a retired type or process, and a set of marks the store recorded marks it | The same |
| `null`, where it is marked | Leaves it: there is nothing to seal |
| Sealed, but no key of the person opens it any more: redacted or forgotten already | Leaves it |
| In the clear otherwise | Refuses: `it holds "plan" in the clear` |
| Sealed for another person | Refuses: `it holds "email" sealed for another person` |
| Not at all | Refuses: `it holds no "note"` |

- **Nothing left to redact.** The call appends nothing and resolves without events, so redacting the
  same field twice appends once.
- **A field moved to [another
  category](/personal-data/changing-the-declaration/#changing-a-category)** is redacted too, under
  whichever key it was sealed anew.
- **A field a forgetting [kept under a legal obligation](/personal-data/categories/)** is redacted
  all the same.
- **An event stored in an older shape** is reached by the names the export gives. What happens to it
  during a deploy is in [How a correction
  works](/personal-data/how-a-correction-works/#an-event-stored-in-an-older-shape).

## What the data reads as afterwards

The field reads `null` from then on, as a forgotten one does. The types say so already:
`string | null`.

| Who reads it | What they get |
| --- | --- |
| `begin` and `evolve` | `null`, so the aggregate's state has the field `null` until the correction sets it |
| A policy or a process that handles the event afterwards | `null` |
| An [upcaster](/guides/changing-events/), which runs on the opened payload | `null` |
| A [rebuild](/guides/rebuilding/), which replays the event | `null` |
| The export | `null`. It names the field in the event's `redacted`, and lists the person's `redactions` |
| A query | `null` in place of the old value, once the read model has projected the redaction |

When `redact` comes while the handler of a command, a policy or a process is running on the old value,
what that run was to store is dropped, and the handler runs again with the same `idempotencyKey`, given
`null`.

The field reads `null` in every copy of the database restored from then on. The forget ledger [redacts
again](/personal-data/how-a-correction-works/#after-a-restore) a backup taken before the redaction.
Only while a [change of the declaration](/personal-data/changing-the-declaration/) waits for you can
that one still show the old value: accept the change and it is redacted.

The old value also goes from what quotes it: snapshots, remembered answers, scheduled commands and
dead letters. [How a correction works](/personal-data/how-a-correction-works/) lists every place,
and what each read model does.

`redact` resolves like a command: `catchUpReadModels({ through })` waits for the read models. An app
wrapped in `readYourWrites(app)` waits by itself. So does the client of the hosts Bounda brings,
unless their `consistency` is `"eventual"` ([reading your own
writes](/guides/deployment/#reading-your-own-writes)).

A test checks the result with [`expectRedacted`](/personal-data/testing/).

## What it refuses

A refusal is a `ValidationError`, and the whole call is refused: no field of any event is redacted.

| You pass | The message says |
| --- | --- |
| No events, an event without its `id`, `type`, `aggregateType` or `aggregateId`, or no fields | What is missing |
| An empty person id | That it needs one |
| The same `id` for two different events | `names the event <id> twice, as two different events` |
| A stream and type the app does not know | `redact cannot reach <aggregateType>.<type>:`, then `the app has no such event type`, `the app runs no such process` or `it carries no state of the process` |
| An event the store does not hold, of another type, or that does not name the person | `redact cannot reach the event <id>:`, then why |
| A field it cannot reach, from the table above | `redact cannot reach the event <id>:`, then why |

[How a correction works](/personal-data/how-a-correction-works/) covers two more:

- an event [stored in an older
  shape](/personal-data/how-a-correction-works/#what-it-refuses-of-an-older-shape), while the
  previous code still runs beside this one;
- an event that changed [between the check and the
  commit](/personal-data/how-a-correction-works/#when-the-transaction-refuses-it).

An event newer code wrote, as during a deploy, fails with
[`SCHEMA_AHEAD`](/reference/errors/#schema_ahead) instead.

When the [forget ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it) does not take
the redaction first, `redact` fails with
[`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable), whose `refusal` is
`null`. Nothing was redacted, so try again. With `refusal` set, the redaction was refused instead:
do not repeat the same call, which does not withdraw what the ledger holds of it ([when the transaction
refuses it](/personal-data/how-a-correction-works/#when-the-transaction-refuses-it)).

## Who is told

- **Recipients.** The runtime tells every [recipient](/personal-data/recipients/) that received data
  of the person in a category redacted.
- **Your read models.** `redact` appends `PersonalDataRedacted` to the stream `bounda:<personId>`. A
  read model may project it from `projections/bounda/personal-data-redacted.ts`, typed
  `PersonalDataRedactedEvent`. It names the events and fields, never a value.
- **The access log.** Each call is
  [recorded](/personal-data/access-log-changes/), with how many events
  and fields it sealed and without naming the person.

## While their processing is restricted

A person who [contested the accuracy](/personal-data/restricting/) of their data is usually
restricted while you check it. `redact` is allowed then, as `forget` and the export are. The command
that appends the correction is not, so it names the [basis](/personal-data/restricting/#processing-restricted-data-anyway)
you append it on, here the consent of the person who asked for it:

```ts
await app.commands.correctEmail(payload, { processRestricted: "consent" });
```

Then lift the restriction with `unrestrict`.

## Correcting without redacting

`redact` is for a value that should not be read again. A value that was right when it was recorded,
as an address before a move, needs only the new event: append it with your own command. The earlier
event keeps the old value sealed under the person's keys, where the export and a rebuild still read
it until you redact or forget it.

## From the command line

`bounda redact <person> --from <file>` reads the events from a file, one a line as JSON ([the CLI
reference](/reference/cli/person/#bounda-redact)).
