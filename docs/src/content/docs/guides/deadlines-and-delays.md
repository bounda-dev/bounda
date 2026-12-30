---
title: Deadlines and delays
description: "Act at a moment: a deadline of a process, a command that runs later, or a policy that does."
---

Three things make the runtime act at a moment instead of at once. Use this page to pick one and to
know when it runs.

| What you want to say | Use |
| --- | --- |
| This process expects something by then | A [deadline](#deadlines) in its state |
| Do this later, and decide against the state then | A [command with `delay`](#delaying-a-command) |
| Act later, whatever happened in between | A [policy with `delay`](#delaying-a-policy) |

A deadline lives in the process's history: the state holds it, and `ProcessDeadlineReached` records
that it came due. [Deadlines are state](/concepts/deadlines-are-state/) explains why there is no
timer.

## Deadlines

A process that has to act at a moment keeps the moment in its state, in a field declared with
`deadline()`. Each one has a handler named after it, `at-<field>.ts`, which runs when it comes due:

```ts
// processes/order-payment/index.ts
export const state = ({ z, deadline, instant }: Process.StateArgs) =>
  z.object({
    reminders: z.int().default(0),
    nextReminder: deadline(),
    paymentDeadline: deadline(),
    paidAt: instant(),
  });

// processes/order-payment/on-order-placed.ts
export const handler = ({ after }: Process.HandlerArgs) => ({
  nextReminder: after("24h"),
  paymentDeadline: after("72h"),
});

// processes/order-payment/on-order-paid.ts
import { asInstant } from "@bounda-dev/core";

export const handler = ({ event }: Process.HandlerArgs) => ({
  paidAt: asInstant(event.timestamp),
  nextReminder: null,
  paymentDeadline: null,
});

// processes/order-payment/at-next-reminder.ts
export const handler = async ({ state, aggregateId, commands, after }: Process.DeadlineArgs) => {
  await commands.sendReminder({ orderId: aggregateId });
  return {
    reminders: state.reminders + 1,
    nextReminder: state.reminders < 2 ? after("24h") : null,
  };
};

// processes/order-payment/at-payment-deadline.ts
export const handler = async ({ aggregateId, commands }: Process.DeadlineArgs) => {
  await commands.cancelOrder({ orderId: aggregateId, reason: "unpaid" });
  return { paymentDeadline: null, nextReminder: null };
};
```

There is no schedule or cancel call. The value of the field is all there is:

| To | Return the field as |
| --- | --- |
| Set it | `after("72h")` |
| Move it | Another moment |
| Cancel it | `null`, which is also what it holds while nothing is due |

**Declare it as it is.** A `deadline()` wrapped in `.describe()`, `.optional()` or the like no
longer counts as one, and the start says so when its `at-` file is there. A `deadline()` and its
`at-` file come in pairs, and none is named `timeout` ([what the start
refuses](/reference/conventions/reactions/#deadline-handler)).

**`instant()` declares a moment the process only records**, such as `paidAt`. Nothing runs for it.
Both are ISO 8601 strings in UTC, typed `Instant`. `asInstant` makes one from a date or a string,
for a handler or a test.

### What `after()` counts from

| In | It counts from |
| --- | --- |
| An `on-<event>.ts` | The event's time |
| An `at-<field>.ts` | The moment that came due |

So a retry, or a handler that runs late, sets the same moment, and a daily reminder does not drift.
After an outage a chain catches up: every missed reminder runs at once, one after another, soonest
first. An app that was down for five hours runs an hourly reminder five times.

A deploy that changes `"72h"` changes the instances that set the deadline afterwards, not the
moments already stored.

### What its handler returns

It returns the field that came due as `null` or as another moment:

- one that leaves the field out does not compile;
- one that sets it back to the moment that came due fails the process.

### When a deadline runs

Each deadline comes due once at each moment.

| Case | What happens |
| --- | --- |
| Several are due | The earliest runs first. The field name breaks a tie |
| The moment is already past | It runs at once |
| The process has ended: completed, timed out, or failed and its dead letter was discarded | It never runs |
| The process is failed | It waits, like the process's events, for the failure to be retried |
| An event stored before it is still to handle | It waits for the process runner to handle it |

**It waits for the events stored before it.** The worker holds a deadline that came due until the
process runner has handled every event stored by then. So an `OrderPaid` stored a second before the
payment deadline clears it first.

This is best effort. When the process runner is stuck, the deadline runs anyway after ten rounds of
the worker. `app.getLag()` counts it in `waitingDeadlines` meanwhile. The aggregate that receives
the command still decides, so `cancelOrder` refuses an order that is already paid.

### When its handler fails

It is handled like an event handler's failure. It is
[retried](/guides/reacting-to-events/#retries-and-timeouts) with the process's back-off. One that
fails for good or runs out of attempts fails the process and is dead-lettered. Losing a race with
another write to the instance does not count as an attempt.

### The process's timeout

The time a process may stay open is a deadline too, `timeout`. It is set from `config.timeout` when
the process starts. Its handler is `at-timeout.ts`, which receives the same arguments. Reaching it
ends the process as timed out, with what the handler returns merged into the final state.

### Events the timeout causes

The events that the commands of `at-timeout.ts` cause still reach the process's own handlers, once
it has ended. An `OrderCancelled` it causes runs `on-order-cancelled.ts` as any other would. So a
compensation written once, where the cancellation is handled, runs however the process ends.

These events are the process's follow-ups. `ProcessTimedOut` lists them as `followUps`, and only
they get through. Not a follow-up:

- what a command sent with `delay` causes;
- an event no handler of the process takes;
- an event that starts the process.

How a follow-up behaves:

- It runs with its own claim and retries, and never completes the process again.
- One that fails for good is dead-lettered without failing the process, which has ended already.
- One that fails retriably holds the events after it until its retry, like any process event.
- Its handler sees the state the timeout left, with what earlier follow-ups changed.
- A deadline it sets never comes due.

**Follow-ups go one hop only.** What their own commands cause finds the process ended. So compensate
in the handler of the event `at-timeout.ts` causes, not further down a chain.

## Delaying a command

A policy can put a command in the future. In a process, reminders and expiries are
[deadlines](#deadlines) instead.

```ts
await commands.sendReminder({ orderId: event.aggregateId }, { delay: "24h" });
```

The compiler checks a literal duration. For one that comes from the environment, `asDuration` checks
it at the call site and returns it typed:

```ts
import { asDuration } from "@bounda-dev/core";

await commands.sendReminder(
  { orderId: event.aggregateId },
  { delay: asDuration(process.env.REMINDER_DELAY ?? "24h") },
);
```

**Its payload is stored as JSON**, and validated in that form when the command is dispatched, so
what would fail when it runs fails at once. A `z.date()` field rejects the string JSON turns a date
into: declare it as `z.coerce.date()`. The handler receives the payload validated when the command
runs, so a schema's transforms apply once.

## Delaying a policy

Delay the policy when the effect itself has to wait, as in *send the welcome email a minute after
the user registers*. The policy exports `delay`:

```ts
// policies/send-welcome-email-on-user-registered.ts
export const delay = asDuration(process.env.WELCOME_EMAIL_DELAY ?? "1m");

export const handler = async ({ event, commands, emailSender, idempotencyKey }: Policy.HandlerArgs) => {
  const { email, name } = event.payload;
  if (email === null || name === null) return;
  await emailSender({ to: email, name, idempotencyKey });
  await commands.recordWelcomeEmailSent({ userId: event.aggregateId, to: email });
};
```

It runs whatever happened in between. When the effect depends on that, as in *remind the customer
unless they paid*, [delay a command](#delaying-a-command) instead: its handler decides against the
state at that moment.

- **When it runs.** The runtime schedules the run when it reads the event, due at the event's time
  plus the delay. A worker that falls behind does not push it later.
- **What it gets.** The event, read when the run comes due and upcast to the shape it has in the code
  then, and everything a live run gets:
  ports, the commands facade, the same `idempotencyKey`, the aggregate's retry settings and time
  budget.
- **When it fails for good.** It is dead-lettered as the policy's, and retrying the letter runs the
  handler at once.
- **Order.** Delayed runs are not ordered among themselves. The worker retries each on its own, so
  the run for a later event can overtake an earlier one that waits for its retry.
- **History.** A pending run lives in the scheduler, not in the event history. The command the
  handler dispatches is what records that the effect happened.

## How it works

For the three of them, a scheduled command, a delayed policy's run and a process deadline:

- One instance at a time claims the entry, however many are running the worker role.
- The run commits with the release of its claim, as a reaction's attempt does ([what that
  means](/concepts/event-store-as-outbox/#what-one-attempt-is)).
- An entry the worker reaches too late in a batch goes back unrun, without counting an attempt.

For a deadline:

- **The state is the only record.** Each process instance has one scheduler entry, at its earliest
  pending deadline, written with the state it comes from. When it comes due, the runtime loads the
  instance and works out from its state what is due, so an entry the state no longer backs runs
  nothing.
- **Its commands count their depth from 0**, so a reminder repeated every day for months never
  reaches [`maxChainDepth`](/reference/configuration/runtime/#policiesmaxchaindepth). Their
  causation still leads back to the step that set the deadline, under that step's correlation.
