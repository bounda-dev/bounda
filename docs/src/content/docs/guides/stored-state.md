---
title: Stored states and scheduled commands
description: A process's state and a delayed command are stored too, and change shape the same way events do.
---

Events are not the only payloads a deploy finds already written. A process keeps its state, and a
delayed command waits as it was dispatched. Both take upcasters of their own.

## A process's state

A process keeps its state in its own lifecycle events, and parses it with its `state` schema
whenever it loads an instance
([a process's state on load](/guides/reacting-to-events/#which-instance-an-event-reaches)), so a
field added with a default and a field taken out are read with no upcaster. A field renamed or
retyped takes `state.upcast.ts` in the process directory, the history of the state as an upcast
module is of a payload. Say `order-payment` counted its reminders as `reminderCount` before
calling it `reminders`:

```ts
// app/domain/order/processes/order-payment/state.upcast.ts
import type { Process } from "./+types/index";

interface StateV1 {
  readonly reminderCount: number;
  readonly nextReminder: string | null;
  readonly paymentDeadline: string | null;
  readonly paidAt: string | null;
}

export const upcasts = [
  // v1 → v2: `reminderCount` became `reminders`
  ({ reminderCount, ...state }: StateV1) => ({ ...state, reminders: reminderCount }),
] satisfies Process.StateUpcasts;
```

It works as an event's chain does:

- `ProcessStarted`, `ProcessHandled`, `ProcessDeadlineReached` and `ProcessTimedOut`, the lifecycle
  events that carry the state, are written with the state's schema version, its upcasters plus
  one. Loading an instance runs each stored state through the upcasters from its version on, then
  through `state`.
- The last upcaster returns the state as `state` takes it, so a field with a default may be left
  out, and the generated `+types` check every link as they do an event's
  ([what the types check](/guides/changing-events/#what-the-types-check)), with `satisfies Process.StateUpcasts`.
- [The context](/guides/changing-events/#what-an-upcaster-knows-about-the-event) is the lifecycle event's: `type` is
  `ProcessStarted` or another of the four, `aggregateId` the instance's id.
- The upcasters run after the state is decrypted, so one that reads a field marked personal takes
  `null` there, as forgetting the person leaves it, and boot refuses one it can tell does not
  ([personal data in a process's state](/personal-data/marking/#in-a-processs-state)).
- Beside `upcasts`, the module exports only [`deadlines`](#renaming-a-deadline): the lifecycle
  events are the runtime's, so there is no type to rename, merge or retire, and the generator
  refuses any other export, such as `formerly`, `merged` and `retired`; the process itself is
  [renamed](/guides/renaming-aggregates/#renaming-an-aggregate-or-a-process) and
  [retired](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process) in its `index.ts`. Boot refuses a
  `state.upcast.ts` for a process without `state`.
- A state written in a version past this code's is never read: a start refuses a store that holds
  one, naming the process, and one newer code wrote after the start makes the step that meets it
  wait with [`SCHEMA_AHEAD`](/guides/changing-events/#what-the-runtime-checks), spending none of its attempts. The
  instances of a [retired process](/guides/renaming-aggregates/#retiring-an-aggregate-or-a-process) are read as stored,
  whatever their version.

A rolling deploy has older code load states newer code wrote. With one upcaster more, older code
sees a version past its own and waits for the deploy. Without one, it parses them with its own
`state`: what that refuses fails the step with `VALIDATION_FAILED`, which holds the instance, and
what it does not declare is dropped when it writes the state again. So a change older code must
not handle, a field retyped or one added that it would drop, takes an upcaster too, even one that
only fills in a value.

A change to what the process does, rather than to the shape of what it keeps, is not an upcaster:
upcasters transform the state, not the steps an instance took. Write a new process for the new
flow.

### Renaming a deadline

A [deadline](/guides/reacting-to-events/#deadlines) is a field of the state, so renaming it takes
an upcaster as any field does, and its `at-<field>.ts` is renamed with it. The lifecycle events
also name a deadline outside the state, the one an instance reached and the one a step failed on,
and `deadlines` says what each name a deadline had before is now. Say `nextReminder` became
`followUp`, and `at-next-reminder.ts` became `at-follow-up.ts`:

```ts
export const upcasts = [
  // v1 → v2 as above, then v2 → v3: `nextReminder` became `followUp`
  ({ nextReminder, ...state }: StateV2) => ({ ...state, followUp: nextReminder }),
] satisfies Process.StateUpcasts;

export const deadlines = { nextReminder: "followUp" } satisfies Process.RenamedDeadlines;
```

- An instance reads a deadline reached or failed under a former name as the one it has now,
  whatever version wrote it: a deadline reached at a moment is not reached there again, and a
  failed one is retried from its dead letter through `at-follow-up.ts`. The moment itself comes
  from the state, and so does the step a deadline reached is caused by.
- A deadline renamed twice names both its former names, `{ reminder: "followUp", nextReminder:
  "followUp" }`, never one onto the other.
- A name stays in `deadlines` as long as an instance may hold a deadline reached or failed under
  it: taken out, those are read under the old name again, and a deadline reached under it can run
  again.
- Boot refuses a target that is no `deadline()` of the state now, a former name that is one, and
  `timeout`, which keeps its name; the generated `+types` refuse the same.

## Scheduled commands

A command dispatched with [`delay`](/guides/reacting-to-events/#delaying-a-command) waits in the
scheduler, and one that gave up waits in a [dead letter](/guides/dead-letters/), both with the
payload the code of their day wrote and under the name the command had then. A command whose payload
changes shape, or that is renamed, while some are stored takes `commands/<command>.upcast.ts`, next
to it: `upcasts`, its schema history, `formerly`, the names it was stored under before, or both. Say
`SettleOrder`, which took a `paymentReference`, became `PayOrder`, which takes a `reference` and
names its order:

```ts
// app/domain/order/commands/pay-order.upcast.ts
import type { Command } from "./+types/pay-order";

interface PayloadV1 {
  readonly method: "card" | "transfer";
  readonly paymentReference: string;
}

export const formerly = ["SettleOrder"];

export const upcasts = [
  // v1 → v2: `paymentReference` became `reference`, and the payload names its order
  (payload: PayloadV1, { aggregateId }) => ({
    orderId: aggregateId,
    method: payload.method,
    reference: payload.paymentReference,
  }),
] satisfies Command.Upcasts;
```

It works as an event's upcast module does:

- **The version.** A command with `n` upcasters is scheduled with schema version `n + 1`, which its
  entry keeps, and its dead letter too, as `schemaVersion`, beside `scheduledAt`. When it runs, from
  the scheduler or by `deadLetters.retry`, its payload goes through the upcasters from that version
  on, then through the command's `payload` schema, as a payload its caller gives does. A letter
  lists its payload as stored, with its `schemaVersion`, under the command's current name.
- **The last upcaster returns the payload as the caller gives it**, the input of `payload`: a field
  with a default may be left out, and the schema's transforms run after it. The generated `+types`
  check every link as they do an event's ([what the types check](/guides/changing-events/#what-the-types-check)), against
  `satisfies Command.Upcasts`.
- **The context** is the stored command's, a `CommandUpcastContext`: `type`, the name it was stored
  under, the current one or one of its `formerly`; `aggregateId`, the aggregate it was sent to; and
  `timestamp`, when it was scheduled, as an ISO-8601 string. For an entry scheduled before Bounda
  kept that, it is when the command was due, and for a letter filed before, when it was
  dead-lettered. Nothing else, no metadata.
- **`formerly`** lists the names the command was stored under, oldest first: command types,
  `SettleOrder` for `settle-order.ts`, written as string literals, as an event's are, each once.
  `app.commands` is one namespace, so none is the name of a command of the app now, of any
  aggregate, nor one another command lists; `bounda generate` and the start refuse it otherwise, in
  the same words. Renaming the file, `settle-order.ts` to `pay-order.ts`, renames the command, so
  the code that sends it, `commands.payOrder(…)`, uses the new name.
- **Nothing else.** The module exports `upcasts`, `formerly` or both: commands are never merged nor
  retired, so `merged` and `retired` are refused. A command the domain no longer sends is deleted
  with its module.
- **A renamed command stays one command.** The store records each command's names with the identity
  they share, the first name of its `formerly` at the first start that records them, in
  `bounda_lineage_names`, as it does an event's. So an answer remembered under an
  [`idempotencyKey`](/guides/idempotent-commands/) replays under the new name, a rename alone
  changes none of its [marks of personal data](/personal-data/marking/#in-a-commands-payload), and a
  reaction retried across the rename gives the commands it sends the same ids: a handler's
  `idempotencyKey` and a delayed command's place in the scheduler stay the same. A start refuses
  code that gives a name the store recorded for one command to another, saying what to do, as it
  does for an event's ([what a start refuses](/guides/renaming-events/#what-a-start-refuses)).
- **The current name, the current shape.** Dead letters, `ScheduledCommandFailed` and the commands
  `PersonalDataForgotten` and `PersonalDataRedacted` name are handed out under the command's current
  name. A person's and a tenant's [export](/personal-data/exporting/) hand a
  stored command out in its current shape too, a redaction judges it in that shape, and the
  [backfill](/personal-data/marking-later/) rewrites one of a command that marks
  personal data in it. Nothing else rewrites the store.

The upcasters run whenever one of those reads a stored command, as well as when it runs: keep them
pure, as an event's.

With no upcaster, a command whose schema changed reads what is stored as it is: what its schema
refuses ends, when it comes due, in a dead letter with `VALIDATION_FAILED`, which a retry fails
again until an upcaster brings it to the current shape. So a change to a command's payload while
some are stored takes an upcaster, even one that only fills in a value; a field added optional, or
with a default, needs none. A command deleted leaves its stored commands to no code: each ends in a
dead letter with `NOT_FOUND` when it comes due. Delete a command once none of it waits, or discard
its letters.

A rolling deploy has the previous code meet commands the new one scheduled. It never runs one in a
shape it does not know: one in a schema version past its own, under a new name the store records for
one of its commands, or under a name the store recorded after it started, waits in the scheduler,
spending none of its attempts and filing no letter, until an instance of the new code runs it;
`deadLetters.retry` rejects with [`CommandAheadError`](/reference/errors/#schema_ahead) (`SCHEMA_AHEAD`)
and leaves the letter `failed`, a person's or a tenant's export fails whole, and a host answers 503.
Its restart is refused once an instance of the new code that renames a command has started, as for
an event's rename; restarted after a deploy that only adds a command, it takes that command for a
deleted one, and files a dead letter for each it meets, which the new code retries. The new code
runs what the previous code still schedules under the old name, in any version its upcasters cover.
Without an upcaster, the previous code reads what the new code scheduled with its own schema, and
what that refuses ends in a dead letter: so a change the previous code must not run takes an
upcaster too. Roll forward ([deploying a change to
events](/guides/releasing/#deploying-a-change-to-events)).
