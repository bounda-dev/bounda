---
title: Forgetting a person
description: One call destroys a person's keys, and what was sealed under them reads as null everywhere.
---

Forgetting destroys keys, not events. The person's events stay where they are, and what was sealed
under those keys reads as `null` from then on:

```ts
const forgotten = await app.forget("c-42");
await app.catchUpReadModels({ through: forgotten });
```

`forget` is on every `BoundaClient`: the app itself, and the client each [host](/guides/serving-requests/)
gives, such as the Durable Object's through `connect`. In one transaction it:

- deletes the person's keys, but those an
  [exemption of article 17(3) keeps](/personal-data/categories/);
- cancels the scheduled commands that hold their data, and removes the dead letters of those that
  gave up;
- appends `PersonalDataForgotten` to the stream `bounda:<personId>`: the runtime's own aggregate,
  `bounda`, has one stream per person it forgot.

A client bound with `as` records who asked on that event, in `metadata.actor`, and so on
`ProcessingRestricted` and `ProcessingRestrictionLifted`.

## What the event says

The payload of `PersonalDataForgotten` is `{ personId, reason, whole, categories, retained, expired,
fingerprints, cancelledCommands, removedDeadLetters }`:

- `reason` is `"requested"` for `forget`, `"objection"` for `forget` with
  [`objection`](#after-an-objection), and `"retention"` when the [retention](/personal-data/retention/) forgot
  them. A forgetting a [forget ledger](/personal-data/forget-ledger/) commits again keeps its id, its time and its
  reason.
- `whole` is `true` when the person was forgotten as a whole, and `false` for
  `forget(person, { categories })` or a category's retention, and for a forgetting committed again
  from the [ledger](/personal-data/forget-ledger/) that kept a key given to the person after it: that key's category is
  then not among `categories` either.
- `categories` are the categories forgotten, every one but those `retained` when `whole`;
  `retained`, those an exemption kept; `expired`, those kept at an earlier forgetting whose
  retention ended now.
- `fingerprints` names the keys it covered, destroyed or retained, by their check value, which
  opens nothing; none for a person who held none.
- The rest are the ids and types of what went, the only record of commands that never became
  events.

`forget(person, { categories })` forgets those categories alone: their keys go, and so do the
scheduled commands, dead letters and snapshots that hold data sealed under them, while the
[remembered answers](#remembered-answers) sealed under them are erased; the rest of the person's
data, and what holds it, stays. Naming a category the app does not
have, or none, is refused with `ValidationError`. It resolves like a command, with the event's
position, so `catchUpReadModels({ through })` waits for the read models that handle it, and a host that
reads its own writes waits for them itself. A person
without a key is forgotten all the same, since a read model may hold what their events carried in
the clear, and forgetting twice appends twice. An empty id is refused with `ValidationError`.

From then on every personal field of theirs reads as `null`, in every event, however old, but
those of a category an exemption kept. A person registered again gets fresh keys;
their old events stay unreadable. A command running
when `forget` commits stores nothing it decided on their data, nor anything sealed under the key
`forget` removed: the state it loaded remembers the key each person's data was read under, its
events name the key they seal each person's fields under, and the store appends them only while
every one of those people still holds that key, checked in the append's own transaction. A
`forget` that commits first makes the append fail with
[`ConcurrencyError`](/reference/errors/#concurrency_conflict), as on a stream that moved, even when another command
gave the person a fresh key meanwhile; the retry decides on the state without their data, and
seals what it writes of them under their fresh key, as for someone registered again.

A scheduled command already running when `forget` comes writes nothing: its claim is gone, so
neither its events nor a dead letter are stored, though its handler may have run. One that a
`forget` misses, stored in the instant between reading the key and the key going, is sealed under
a key no one holds: it is dropped when it comes due, unrun, and the worker logs `scheduled command
dropped: its person was forgotten`. The [dead letters](/guides/dead-letters/) list shows a
scheduled command's payload with its fields opened.

A policy or a process whose handler is running on an event of theirs when `forget` comes stores
nothing of that run: neither the process's state, nor what its commands produced, nor a command it
delayed. The handler runs again, with the same `idempotencyKey`, on the event as the forgetting left
it: with the fields forgotten as `null`. A handler that starts once `forget` has resolved is given
it that way from the start.

A [snapshot](/concepts/long-streams/#snapshots) holds the state with the person's fields opened,
sealed under the [database's key](/personal-data/keys/#three-keys-deep) alone, so the same transaction removes every
snapshot whose state carried a field of theirs under a key that goes or is kept; each one names the
people it holds and the key it read each one under, and none is written for a person who no longer
holds that key in force. The next command on such an aggregate folds it from its first event, with
the fields forgotten, and the snapshot after it holds them as `null`.

The message of an error a handler throws may quote a personal field it read, of any category, so a
[dead letter](/guides/dead-letters/#what-a-letter-holds) keeps the message and the stack encrypted
under every key the person its work names holds, one inside the other, and forgetting any category
of theirs leaves the letter in place with them reading as `null`. The keys are those the work read their data under: a person forgotten while the handler
was failing, and given a fresh key before it gave up, has the text encrypted under a key nobody
keeps, so it reads as `null` too instead of opening under the fresh key; the stream's `ScheduledCommandFailed` and `ProcessFailed` name the error's class and code
and never its text, and so does the last error the inbox and the scheduler keep of a claim.

The runtime's own log lines and spans carry no error's text: an error is logged and traced by its
class, its code and the ids of what failed, and the line that files a dead letter names the letter,
whose text `app.deadLetters` opens for as long as the person is not forgotten. Only
[`runtime.telemetry.errorText: "include"`](/reference/observability/#error-text), or
`BOUNDA_ERROR_TEXT=include`, puts the message and the stack there, in the clear, out of `forget`'s
reach: keep it to development. What your server throws outside the app is logged by your server, and
many frameworks log every message and stack: log it through
[`errorFields`](/guides/serving-requests/#a-whole-host), which follows the same rule, or, with React
Router, through [Bounda's `handleError`](/guides/react-router-hosting/#logging-errors). With Next.js, [what
Bounda throws](/guides/nextjs-hosting/#what-reaches-the-logs) reaches the log without its message.

What `forget` does not reach is text your code writes elsewhere and data left unmarked: your logs
keep whatever you wrote to them, an event's payload written in the clear, with the data in a field
you did not mark, stays readable, a command's payload left unmarked is stored as it came, and the
error of work that names nobody, such as a deadline of a process whose state names nobody or a
scheduled command whose payload marks nothing, stays in its dead letter in the clear. Log and throw with ids, not the data itself,
and mark every field that holds it. A letter retried or discarded keeps its text, sealed or not,
until it was resolved longer ago than
[`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters), 30 days by
default. A subscriber's last failure, kept in the clear when its
event names nobody, goes once the subscriber got past it, or the app stopped running it, longer ago
than [`runtime.subscriberFailures.retention`](/reference/configuration/runtime/#subscriberfailuresretention), 30
days by default.

Nor does it reach the person's id itself, which [stays where it
was](/reference/limitations/#a-persons-id-after-a-forgetting), or the [records of the access
log](/personal-data/access-log/#records-that-name-a-person) that name them. Nor does it reach the `actor` in the metadata of events, who acted on them (see
[Who acts](/concepts/ids-causation-and-correlation/#who-acts)): it is an id, as a person's id is,
so bind clients with the id of a user or a service, never their name or email.

## After a withdrawn consent

Forgetting a category erases what it held. It does not stop you from filling it again. The next event
that carries a field of that category gives the person a fresh key, and the value reads as any other:
Bounda cannot tell a new consent from an import of last month's list.

So record the withdrawal as an event of your own, and have the commands that write the category look
at it:

```ts
// app/domain/customer/commands/subscribe-to-newsletter.ts
export const rejections = () => ({
  ConsentWithdrawn: "The customer withdrew their consent and has not given it again",
});

export const handler = ({ command, state, events, reject }: Command.HandlerArgs) => {
  if (state.newsletter === "withdrawn" && !command.payload.consentGiven) {
    return reject("ConsentWithdrawn");
  }
  return [events.newsletterSubscribed({ email: command.payload.email })];
};
```

The same goes for an [objection](#after-an-objection), to direct marketing above all. The event that
records either needs no personal data, so it survives the forgetting.

## After an objection

Article 21 gives the person three objections, which the [export](/personal-data/exporting/) lists
from each category's basis and [purposes](/personal-data/categories/#purposes-and-exemptions):

| Right | Article | Categories | What the app does |
| --- | --- | --- | --- |
| `objection` | 21(1) | on `public-task` or `legitimate-interests` | weighs it, the processing held with `restrict(person, { ground: "objection-pending", categories })`, then forgets the categories if it upholds it, or lifts the restriction |
| `objection-to-direct-marketing` | 21(2) | for `direct-marketing` | forgets the categories at once: nothing is weighed |
| `objection-to-research-or-statistics` | 21(6) | for `scientific-or-historical-research` or `statistics`, but on `public-task` | forgets the categories it reaches |

Only an objection under 21(1) is weighed, so only it is held pending: `restrict` with
`objection-pending` is refused with `ValidationError`, and does not compile, for a category on
another basis or for `direct-marketing`, since article 21(3) stops that processing with nothing to
weigh and 21(6) leaves nothing but a task in the public interest, which is `public-task`. No
exemption keeps a category for direct marketing past a forgetting, so
`forget(person, { categories })` erases it at once. Under [the
FADP](/reference/fadp/#what-a-forgetting-keeps), [the
LGPD](/reference/lgpd/#what-a-forgetting-keeps) or [the
CCPA](/reference/ccpa/#what-a-forgetting-keeps), with neither the GDPR nor the UK GDPR beside it, one can.

Once the app upholds an objection, it forgets with `objection`:

```ts
await app.forget("c-42", { categories: ["census"], objection: true });
```

An exemption of article 17(3) spares data from erasure, but does not let the controller go on
processing what the person objected to: article 21(1) has it stop, but for legal claims. So of a
category an objection reaches, `objection` keeps only what a `legal-obligation` or `legal-claims`
exemption keeps, which the processing objected to does not need, and ends too what an earlier
forgetting kept of it under `public-task`, `public-health` or `archiving-research-or-statistics`.
A category no objection reaches is forgotten as without it. `PersonalDataForgotten` records it with
`reason: "objection"`, which a [forget ledger](/personal-data/forget-ledger/) keeps, so a restore forgets again the same.
`bounda forget <person> --objection` does it from a terminal. Whether an objection under 21(1) or
21(6) holds is the app's to decide, and so is telling the person of these rights at the latest in
the first communication, as 21(4) asks.

## Remembered answers

A command dispatched with an [`idempotencyKey`](/guides/idempotent-commands/) remembers what it
answered, so a retry answers the same. That answer is the personal data of the person the command
touches, the one its payload names with `person` or whose aggregate is the person: a rejection's
message may quote anything the handler saw, the state and the payload, of any category. So the
whole of it, the result or the rejection and the fingerprint of the command's payload, is
encrypted under every key that person holds in force, one inside the other, and under one of each
category the payload holds a value of, created when they hold none; a rejection is also encrypted
under the keys of everyone whose data the state it was decided on held, as they were read. An
answer that concerns nobody is encrypted under the [database's key](/personal-data/keys/#three-keys-deep). The key a
caller chose, which may quote someone too, is sealed with the answer, and the answer is filed under
an HMAC of it, under a key derived from the database's. The answer also names the
[marks](/personal-data/marking-later/) it was sealed under: one sealed under other marks may quote, in the
clear of any key of today, what the marks of today make personal, so a replay of it rejects with
`IdempotentAnswerErasedError`, and the walk of the backfill erases it. An answer kept by an earlier
version, filed under the key itself and in the clear, is erased and filed under the key's HMAC
before the first lookup that misses, so a retry of what it recorded is refused instead of run
again, and by the walk too.

Forgetting any category of anyone an answer names destroys a key it needs: the answer no longer
opens anywhere, in the database or in any copy of it, without being found. `forget` also erases it
in the live store, leaving the key alone, and so does a [redaction](/personal-data/correcting/) of
the person's data, which may have changed what it quotes. A dispatch under that key then rejects
with `IdempotentAnswerErasedError` (`IDEMPOTENT_ANSWER_ERASED`) and runs nothing until the key
expires: a late retry neither repeats what the command did nor brings back data the person had
erased. Its payload is not compared any more, since its fingerprint went with the answer. Replaying
an answer is processing the person's data, so a [restriction](/personal-data/restricting/) of anyone
it names refuses it, as it would refuse the command, unless the dispatch names a basis with
`processRestricted`. The export hands out the answers remembered of the person in `answers`, and
holds back one that names someone else too, which it may quote (see [someone else's
data](/personal-data/exporting/#someone-elses-data)).
