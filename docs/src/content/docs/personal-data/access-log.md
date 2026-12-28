---
title: Who opened what
description: A record of every time the app opened someone's personal data, who asked for it and how the call ended.
---

The access log records who opened whose personal data, and when. You need it when someone asks you to
account for that: the person, an auditor, or you after an incident.

It is on from the start. Every call that hands out a person's data in the clear leaves a record, however
the call ends. Without any setup, each record goes to the app's logger at `info`, with the message
`personal data accessed` and the record as its fields.

Two related logs have pages of their own:

| What happened | Where it is recorded |
| --- | --- |
| Someone's data was erased, restricted, corrected or purged | The same access log: [Changes in the access log](/personal-data/access-log-changes/) |
| A request was refused before it reached the app's data | A second log: [The host log](/personal-data/host-log/) |

## Where the records go

To send the records somewhere else, such as a log pipeline kept apart, a SIEM or a table in another
database, write `bounda.audit.ts` at the project root, beside `bounda.config.ts`:

```ts
// bounda.audit.ts
import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = async ({ access, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(access) });
};

// Where the host log goes: see The host log.
export const onHostRejection: Audit.OnHostRejection = ({ rejection, logger }) => {
  logger.info("request refused", { ...rejection });
};
```

`onPersonalDataAccess` receives:

| Argument | What it is |
| --- | --- |
| `access` | [The record](#what-a-record-says) |
| `env` | The host's environment, as a port's `create` receives it |
| `tenant` | The tenant the call was for |
| `logger` | The app's logger |

- **Both functions are required.** The app refuses to start when the module lacks either one.
- **Every host uses it.** `bounda generate` puts the module in the registry, which checks it against
  `AuditModule`. So the app calls it however it starts, with `boot()` or `createApp`, or in a Durable
  Object.
- **A test app never calls it.** `createTestApp` sends the records to its `logger`, or to the
  `onPersonalDataAccess` the test passes.
- **Records are never sampled**, unlike a trace. A logger that drops `info` does drop them.
- **Nothing is written to the app's own store.** That would be a write on every read. A record that
  names a person is also personal data, which `forget` would then have to reach.

## What a record says

| Field | What it is |
| --- | --- |
| `operation` | What was called, as in [the table below](#which-reads-are-recorded) |
| `actor` | Who called, from the client's [`as`](/concepts/ids-causation-and-correlation/#who-acts); `null` for a client that names nobody |
| `persons` | The ids of the persons whose data was read, each once, in the order read; `MAX_ACCESS_PERSONS` of them at most |
| `personCount` | How many there were in all, so a query that lists every customer still gives a bounded record |
| `at` | When, on the app's clock |
| `outcome` | [How the call ended](#how-a-call-ended) |
| `errorName`, `errorCode` | What the call rejected with; `null` unless it `failed` or was `refused` |
| `restricted` | For a call that named a [basis](/personal-data/restricting/#processing-restricted-data-anyway) to read restricted data: `{ basis, persons, personCount }`, the persons whose restricted data it opened. `null` for every other call |
| `detail` | What is particular to the operation |
| `unattributed` | On a query's record alone: see [Queries](#queries) |

`persons` inside `restricted` stops at `MAX_ACCESS_PERSONS` too. The basis comes from the call's
`includeRestricted` or `processRestricted`, or from a module's `restricted`.

## How a call ended

| `outcome` | When |
| --- | --- |
| `ok` | The call handed its result out, or found nothing to hand out |
| `failed` | It rejected after it read. Its error may quote what it read, as a handler's `cannot reach ana@example.com` does |
| `refused` | It rejected before it opened anything |
| `started` | [An export](#exports) is about to hand out its first part |
| `cancelled` | The reader of a [streamed export](/personal-data/exporting/#a-long-history) stopped before its end |

A call is `refused` for:

- an argument that does not validate, or an `includeRestricted` that is no basis;
- a read model whose database is [not served](/guides/after-a-restore/#read-models-in-another-database);
- a dead letter that is already settled, or not there, on `retry` and `discard`;
- stored letters or failures that could not be read, and so are still sealed.

A refused call names no one, since it opened nothing. Two things stay in its record: the person an
export or `recipientsOf` was asked for, when the id is valid, and the basis the call named, when it is
one.

An error is named as a log line names it. `errorName` is its class. `errorCode` is the `code` of an
error of Bounda's, such as `READ_MODEL_RESTORING`, `RESTORE_UNRECONCILED` or `VALIDATION_FAILED`, and
`null` for any other. The error's message is never there: it may quote what was read, and the log
outlives the traces that carry it.

## Which reads are recorded

Each call leaves one record, and an export one more as it starts.

| `operation` | `persons` | `detail` |
| --- | --- | --- |
| `query` | Those whose rows or data the query read: see [Queries](#queries) | `{ query, readModel }` |
| `exportPersonalData`, of a call of `streamPersonalData` too | The person: see [Exports](#exports) | What it handed out |
| `exportTenant` | The first persons handed out: see [Exports](#exports) | What it handed out |
| `recipientsOf` | The person | `{ recipients }`, how many; `null` when it failed |
| `deadLetters.list` | Those [the letters name](#dead-letters-and-subscriber-failures) | `{ letters }`, how many |
| `deadLetters.get`, `deadLetters.retry`, `deadLetters.discard` | Those the letter names | `{ letter }`, its id |
| `captureReproduction` | Those the letter names, and those of the [history it read](/guides/reproducing-a-failure/) | `{ letter }`, its id |
| `subscriberFailures.list` | Those the failures name | `{ failures }`, how many |
| `subscriberFailures.get` | Those the failure names | `{ subscriber }`, its name |
| `command`, `policy`, `process` | The restricted persons whose data it read on its [basis](/personal-data/restricting/#processing-restricted-data-anyway); recorded only when there are some | `{ handler }`, the command's type, or the policy's or process's key |
| `disclosure` | Those whose data went to a [recipient](/personal-data/recipients/): see [Recipients](#recipients) | `{ recipient, handler, categories }` |
| `recipientNotice` | No one: see [Recipients](#recipients) | `{ recipient, event, eventId, categories, superseded }` |

### Queries

A query belongs to the read model whose directory its module is in. It is recorded when either holds:

- That read model has a field marked `.personal()`. One that only marks a field `.person()` is recorded
  when the query names `includeRestricted`.
- A port's answer or a raw read named someone, through `returnsPersonalData` or `client.rawReadOf`,
  whatever the read model.

Whom it names is decided by what the query read, not by its result. A handler that turns the rows into
another object still handed their data out.

| The query | Its record |
| --- | --- |
| Reads rows through its `table` or `client`, in `repository` or `handler` | Names those the `person` field names in the rows it read |
| Calls a port or a raw read that says whose data it returned | Names them too, after the others |
| Reads rows and answers only a count | Names the persons of those rows |
| Only calls `table.count()` | Names no one |
| Matches no row | `ok`, naming no one |
| Throws in its `repository` or `handler` | `failed`, with the persons it had read until then |
| Composes another query | None of its own, unless one of the two conditions above holds for it. The one it calls records itself, as the same actor |
| Takes `client.raw` on a read model with a field [kept in the clear](/personal-data/read-models/#in-the-clear) | Has `unattributed: true` |

`unattributed: true` says that the query took the driver, and that whose rows it read through it is
unknown. `persons` then names only those of the rows read through `table` and `client`, and those a port
or `client.rawReadOf` named. Fields [sealed at rest](/personal-data/read-models/#sealed-at-rest) need no
such warning: the driver hands them out as ciphertext, which opens for no one.

A query also receives the actor, in its `repository` and its `handler`, so it can read only what whoever
asks may see: see [Queries](/guides/read-models/#queries).

### Exports

An export leaves two records with the same `exportId`: `started`, written before it hands anything out,
then one that says how it ended.

| What you find | What it means |
| --- | --- |
| `started`, then `ok` | It handed everything out |
| `started`, then `failed` or `cancelled` | It stopped part way. `detail` says how much it had handed out |
| `started` alone | Its reader left it part way without stopping it, its process died, or the hook did not take the closing record |
| `refused` alone | It was refused before it read |
| `failed` alone | It failed before it handed anything out |

**A person's export** names the person. With `includeWithheld`, it names after them everyone else whose
data may be quoted by the values it opened in spite of [article
15(4)](/personal-data/exporting/#someone-elses-data). When the person's data changes while
`exportPersonalData` reads, it starts again under a new `exportId`, with records of its own, up to
[`commands.concurrencyRetries`](/reference/configuration/runtime/#commandsconcurrencyretries) times. Its
`detail` holds:

| Field | What it is |
| --- | --- |
| `exportId` | The export's id |
| `events`, `redactions`, `scheduledCommands`, `deadLetters`, `subscriberFailures`, `answers`, `readModelRows`, `recipients` | How many of each it had handed out by then |
| `withheld` | How many of those held a value back under article 15(4), or opened it with `includeWithheld` |
| `includeWithheld` | Whether it was asked for with it |
| `laws` | The [laws it was asked under](/personal-data/exporting/#the-laws-it-is-asked-under), by name. Empty when it was refused for the person's id or for its `laws` |

**A tenant's export**, `exportTenant`, names the first persons it handed out, none at its start, and
`personCount` counts all of them so far. Its `detail` holds:

| Field | What it is |
| --- | --- |
| `exportId` | The export's id, which its header holds too |
| `persons`, `recipients`, `forgottenRecipients`, `events`, `scheduledCommands`, `deadLetters`, `subscriberFailures`, `answers`, `readModelRows`, `forgetLedgerEntries` | How many parts of each kind it had handed out by then |

### Dead letters and subscriber failures

A [dead letter](/guides/dead-letters/) or a subscriber's failure holds an error's text, which may quote
anyone whose data the work read. So its record names everyone that text is sealed under: the person its
event names, the one a process's state names, and those whose data the run read. A letter also names
those its payload holds data of.

A `get` that finds nothing is recorded `ok`, naming no one, as a query that matches no row is.

### Recipients

`disclosure` records a call to a port that [sends personal data](/personal-data/recipients/), before the
port is reached:

| Field of `detail` | What it is |
| --- | --- |
| `recipient` | The port with the implementation the data went through, such as `customer.mailer.mailchimp` |
| `handler` | The command, policy, process or query that called the port |
| `categories` | The categories recorded as disclosed |

Its `persons` are those whose data of the recipient's categories the work had read.

`recipientNotice` records each attempt to tell a recipient of a change, `failed` when its handler
failed. It names no one. `personCount` is 1,
the person the event is about, and 0 for a forgotten tenant.

| Field of `detail` | What it is |
| --- | --- |
| `recipient` | The port with the implementation whose recipient was told |
| `event`, `eventId` | What it was told of |
| `categories` | The categories concerned |
| `superseded` | `true` when a [later forgetting](/personal-data/recipients/#when-a-later-forgetting-supersedes-it) made the notice pointless |

## When the sink is down

Data handed out without its record is what an access log exists to rule out. So a call waits for
`onPersonalDataAccess`, and when it throws, the call rejects with that error.

| The call | When the hook throws |
| --- | --- |
| A read | Hands out neither its result nor its own error |
| An export, as it starts | Hands out nothing |
| `deadLetters.retry`, `deadLetters.discard` | The retry or the discard is done, so that its record can say how it went. The call still rejects, without the letter |
| A `disclosure`, as a port that sends personal data is called | The port is not reached |
| A `recipientNotice` | The recipient was told already. The notice is tried again, with the same `idempotencyKey` |

A sink that is down so stops the reads it would have recorded. To let them through, catch the failure
inside the hook and keep the record somewhere else.

The hook runs once the call has read and before it settles, or as the call is refused. For an export it
also runs before the header goes out.

## Records that name a person

A record names, in `persons` and `actor`, people by their id. It is in your sink, outside the store, so
nothing Bounda does to a person reaches it:

| What | What it does not do |
| --- | --- |
| [`forget`](/personal-data/forgetting/) | Remove their id from the records already written |
| [`exportPersonalData`](/personal-data/exporting/) | Hand over the records that name them |

What to do in the sink:

- **Give it a retention of its own**, as long as you need to account for who opened what.
- **Search it by id** when a person asks who has seen their data, and weigh what to say of the `actor`,
  who is someone too. A record names `MAX_ACCESS_PERSONS` people at most, so one whose `personCount` is
  higher, or that is `unattributed`, may be about them without naming them.
- **Use [ids that say nothing](/personal-data/marking/#whose-id-it-is)**. Once the person is forgotten,
  the id in a record leads to no value of theirs in the store.

## What is not recorded

The log sees what Bounda hands out through a client.
[Limitations](/reference/limitations/#the-access-log) lists what goes around it, such as a script that
opens the read model's database.
