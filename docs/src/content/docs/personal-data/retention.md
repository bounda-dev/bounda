---
title: Retention
description: "Forget people on your behalf: after inactivity, when a purpose ends, or category by category."
---

The GDPR's storage limitation asks that personal data be kept no longer than its purpose needs.
Bounda covers the two ways a purpose ends: a person who stops coming back, and something the
domain decides.

## Inactivity

```ts
// bounda.config.ts
export default defineConfig({
  storage: sqlite({ path: "./data/app.db" }),
  runtime: { personalData: { retention: "730d" } },
});
```

With `runtime.personalData.retention` set, the runtime forgets a person no event has named for that
long, as `forget` does, with `reason: "retention"` in `PersonalDataForgotten`. There is no default:
without it nobody is forgotten for inactivity. The setting is app-wide, with no override per
aggregate, because a person's events span aggregates: a customer who places an order is active, as
a customer, whatever aggregate the order is.

Activity is an event of the app's aggregates that names the person, by its field marked `person`
or its aggregate's id, as the [export](/personal-data/exporting/) finds them. [Which events
count](#what-counts-as-activity) is worth a look before you choose a retention. The runtime's own
events on `bounda:<personId>` are not activity: restricting or lifting a restriction does not
start the clock again, and neither does forgetting, which the runtime records instead. A person
active again after being forgotten starts a new clock from that activity; their old events stay
unreadable. A person with any [restriction](/personal-data/restricting/) is left alone while it lasts,
since keeping their data is what they asked for, and is forgotten once it is lifted if they are due
by then. A [category's own retention](#each-category-for-its-own-time) waits only for a restriction
that covers the category.

No timer is armed per person. A subscriber of the dispatcher, `retention`, follows the stream from
its first event and records in `bounda_persons` when each person was last active and last
forgotten, with its own checkpoint, in batches, like any subscriber; it shows in the lag, and
started over from the first event it records the same rows. Every pass of the scheduled-command
worker then sweeps: an indexed read of the persons whose last activity is older than the
retention, not restricted and not forgotten since, a bounded batch of them each forgotten in a
transaction of its own. One instance sweeps at a time, under a lease kept in `bounda_checkpoints`
that the others leave alone until it lapses, two minutes after the holder last renewed it; an
instance that stalled past its lease stops at the next person, and the one that took it over goes
on. The deadline is worked out at sweep time from the setting, so a longer one applies at once, to
everyone; a shorter one, or turning it on over a history, destroys nothing until you [accept
it](/personal-data/changing-the-declaration/), and whoever was already inactive for that long is forgotten in the
passes after that. A person named by an event the subscriber has not recorded yet is
left for a later pass, read in the transaction that forgets them, so nobody is forgotten for an
activity the row does not show yet, nor twice when a lease changes hands mid-way; an event stored in
a transaction running beside it may still be forgotten with them, as one a command stores while
`forget` runs may be. A person the sweep could not forget, because their forget failed or their
row is behind, waits on their own, half a minute at first and twice as long after each failure up
to an hour, while the pass goes on with the next ones. The wait is kept on their row in
`bounda_persons`, written only when an attempt does not succeed, so every instance skips them
until it ends and a restart backs off from where it was; their next activity, or their
forgetting, clears it. `nextDueAt()` names the end of that wait, so a host never wakes for them
again at once. A database that cannot keep the wait, read-only after a failover say, pauses the
sweep in that instance instead, for as long and growing the same way.

A host without a polling worker learns of it from `app.nextDueAt()`, which names the earliest
retention deadline with the scheduled commands, so a [Durable Object](/adapters/cloudflare/)
arms its alarm for it.

### What counts as activity

What an event says of the person decides it, never who caused it:

| Event | Starts the clock again |
| --- | --- |
| Its type marks a field `person` or `personal`, even one it leaves out | Yes, though the person did nothing: a monthly statement, a correction by your staff, an import |
| Its type marks neither, as a `LoggedIn` with an empty payload | No, even on the person's own aggregate |

So a dormant customer who gets a statement every month never expires, and one who only logs in may
expire while they still use the app. To make the second count, give the event a field marked
[`person`](/personal-data/marking/) that holds their id.

To choose yourself what counts, let a process forget them instead. It moves a
[deadline](/guides/deadlines-and-delays/#deadlines) at each event you take for activity, and ignores
the rest:

```ts
// app/domain/customer/processes/dormancy/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.customer.CustomerRegistered, events.customer.LoggedIn],
  timeout: "36500d",
});

export const state = ({ z, deadline }: Process.StateArgs) => z.object({ dormant: deadline() });
```

```ts
// on-customer-registered.ts, and the same in on-logged-in.ts
import type { Process } from "./+types/on-customer-registered";

export const handler = ({ after }: Process.HandlerArgs) => ({ dormant: after("730d") });
```

```ts
// at-dormant.ts
import type { Process } from "./+types/at-dormant";

export const handler = async ({ aggregateId, forget }: Process.DeadlineArgs) => {
  await forget(aggregateId);
  return { dormant: null };
};
```

`timeout` is how long the process itself lives, so it is longer than anyone stays a customer. Left
out, the process ends after [seven days](/reference/configuration/runtime/#processestimeout) and its
deadline never runs.

Before you rely on it:

- **It knows only who does something from then on.** A process does [not replay the
  history](/guides/reacting-to-events/#reactions-start-when-they-are-deployed), so someone who left
  before you deployed it has no deadline. Keep `runtime.personalData.retention`, longer than the
  deadline, for them. It goes on counting by the table above, so give every event the process counts
  a field marked `person`, or it forgets whoever only logs in.
- **A declared category** still has its own retention, counted from any activity.

## End of purpose

The domain knows when a purpose ends, so a [process](/guides/sagas/) decides: "forget the customer
30 days after their account closed, unless it reopens" is a process started by `AccountClosed`,
completed by `AccountReopened`, with a timeout of 30 days whose handler forgets them.

```ts
// app/domain/customer/processes/erasure/index.ts
import type { Process } from "./+types/index";

export const config = ({ events }: Process.ConfigArgs) => ({
  startedBy: [events.customer.AccountClosed],
  completedBy: [events.customer.AccountReopened],
  timeout: "30d",
});
```

```ts
// app/domain/customer/processes/erasure/at-timeout.ts
import type { Process } from "./+types/at-timeout";

export const handler = async ({ aggregateId, forget }: Process.DeadlineArgs) => {
  await forget(aggregateId);
};
```

Policies and processes receive `forget(personId, options)` in their arguments, next to `commands`,
with the same `categories` a client's `forget` takes. It
forgets as `forget` on the app does, with `reason: "requested"`, inside the run's own unit of work:
the forgetting commits with the run's commands and its step, in the same transaction, or not at
all, so a run that fails and is retried forgets once. It resolves before the commit, and
rejects an empty id with `ValidationError`. The `PersonalDataForgotten` it appends is caused by the
event the handler reacted to, one hop deeper, as its commands are.

It waits while the person has a [restriction](/personal-data/restricting/#a-forget-of-your-code) that
covers what it would forget, as the retention does. The run becomes a dead letter, and forgets them
once the restriction is lifted. A process handles first what arrived meanwhile, so the customer
above who reopened their account is not forgotten. A policy or a process that has to forget all the same exports the
basis that allows it, as `restricted`.

## Each category for its own time

"Keep the invoices six years, the profile thirty days" is two [categories](/personal-data/categories/), each with
its retention. A declared category is forgotten on its own once the person has been inactive for
its retention, as `forget(person, { categories })` does, with `reason: "retention"` and `whole:
false`: the profile goes thirty days after their last activity, the invoices six years after it,
whatever the other categories do. A category an [exemption](/personal-data/categories/) keeps is forgotten that
way too when its retention ends, even when the app's retention forgot the person as a whole earlier:
that forgetting kept it, and its time runs from the activity it kept.

Activity is the person's, as for the app's retention: any event of the app's aggregates that names
them, whatever category it carries, so a customer who keeps ordering keeps their profile. The sweep
reads each category's keys by their last activity, recorded on every key the person holds in force
by the same subscriber, `retention`, which runs whenever the app has a retention or declares a
category. A key the sweep could not forget waits on its own row, as a person does. `runtime.personalData.retention` is the default
category's retention, and forgets the person as a whole: every category but those a legal
obligation keeps, after which each declared category has nothing left to forget but what was
kept.

A [restriction](/personal-data/restricting/) holds the categories it covers, and the person's others
go on being forgotten when their own retention ends:

| Past its retention | Waits while the person has a restriction | Forgotten |
| --- | --- | --- |
| A category | of that category, or of them as a whole | Once no restriction covers it, whatever others remain |
| The app's, which forgets the person as a whole | of any category, or of them as a whole | Once none remains |

### Data that expires on a date of its own

A retention counts from the person's last activity, for everything a category holds of them at once.
It does not age each record. With `invoices` kept `6y`, the invoice of ten years ago is still there
while its customer keeps buying, though the law that asked for it no longer does.

When each record has to go by its own date, keep its personal data out of the events, behind a
[port](/guides/calling-the-outside-world/):

- The port's store holds the document with its date, and deletes it when the date comes.
- The event holds the document's id.
- Export and erasure do not reach that store. File each document under its person's id, and add theirs to
  the person's export.
- Delete theirs from a [policy](/guides/policies/) on `PersonalDataForgotten`, but only what may go then.
  That event also tells of [one category forgotten alone](/personal-data/forgetting/#what-the-event-says),
  such as the profile, and knows nothing of a duty to keep what the port holds. Leave a document the law
  requires to its own date.
- Do not count on the port being told as a [recipient](/personal-data/recipients/#what-was-disclosed):
  what a command passes it straight from its own payload is not recorded as disclosed.

### Data you need for a claim of your own

The retention does not know that you are in a dispute with someone. When it ends, their data goes,
though article 17(3)(e) of the GDPR would let you keep it for your claim.

- **For the claims that may come**, choose a retention that covers the time you have to bring or answer
  one, counted from the person's last activity.
- **For one already open**, copy what it needs to the file of the case, in a store of its own, before
  the retention ends.

`restrict` with `legal-claims` does hold the retention, but it is not made for this. Its ground,
18(1)(c), is a claim of the person's. It refuses the commands that touch them, and tells their
recipients.
