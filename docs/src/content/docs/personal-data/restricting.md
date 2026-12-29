---
title: Restricting processing
description: Keep a person's data and stop using it, until the restriction is lifted.
---

A person may ask you to keep their data but stop using it for a while: the GDPR's restriction of
processing, article 18. `restrict` does that. It takes the ground of article 18(1) the restriction
rests on:

```ts
const restricted = await app.restrict("c-42", { ground: "accuracy-contested" });
await app.catchUpReadModels({ through: restricted });
```

`restrict` is on every `BoundaClient`, next to `forget`. It resolves like a command:
`catchUpReadModels({ through })` waits for the read models. A host that [reads its own
writes](/guides/deployment/#reading-your-own-writes) waits for them itself.

| Ground | Article 18(1) | When |
| --- | --- | --- |
| `accuracy-contested` | (a) | The person contests the accuracy of their data, while you verify it |
| `unlawful-processing` | (b) | The processing was unlawful, and the person asked to keep the data rather than erase it |
| `legal-claims` | (c) | The app no longer needs the data, and the person needs it for a legal claim |
| `objection-pending` | (d) | The person objected under article 21(1), while the objection is weighed. Only for [some categories](#on-a-pending-objection) |

What a [forgetting kept under an exemption of article 17(3)](/personal-data/categories/) is
restricted too, without anyone asking. It is kept for what the exemption serves and for nothing
else, until its retention ends.

## The whole person or some categories

Without `categories` the person is restricted as a whole. With them, only those
[categories](/personal-data/categories/) are, as when the person contests one kind of data:

```ts
await app.restrict("c-42", { ground: "accuracy-contested", categories: ["contact"] });
```

A person may hold several restrictions at once, one per ground, each with the categories it covers.
Restricting them as a whole on a ground takes the place of the categories restricted on it.

### On a pending objection

`objection-pending` holds only a category whose objection is weighed:

| Category | Can be held on it |
| --- | --- |
| On `public-task` or `legitimate-interests` | Yes, unless it is processed for [direct marketing](/personal-data/forgetting/#after-an-objection), whose objection weighs nothing |
| `default`, which declares no basis | Yes |
| On another basis | No |

Under the UK GDPR those on a [recognised legitimate interest](/reference/uk-gdpr/#lawful-basis) can be
held on it too. [The FADP](/reference/fadp/#basis), [the LGPD](/reference/lgpd/#objections) and [the CCPA](/reference/ccpa/) weigh no
objection, so under them alone only `default` can. The objection of article 21(1), the one that is weighed, reaches no other basis. A person who no longer
wants a category on `consent` withdraws the consent, and you forget it with
`forget(person, { categories })`.

The person as a whole is held on it only while every category of the app is in the "yes" rows.
Otherwise name the categories the objection reaches: the types refuse the call without them.

The categories the types take depend on the ground. Code that holds the ground in a variable narrows
it first, `ground === "objection-pending" ? … : …`.

## What it records

In one transaction `restrict` records the restriction and appends `ProcessingRestricted` to the
stream `bounda:<personId>`. The event holds ids and names alone:

- the ground and the categories;
- the [announced lifts](#when-it-is-announced-or-restricted-again) it calls off;
- every restriction the person has after it.

A restriction that adds nothing and calls off no lift appends nothing and resolves without events.

**It is refused with `ValidationError`** for:

- an empty id;
- a ground the article does not name;
- categories that are empty, or that the app does not have;
- `objection-pending` of a category, or of the person as a whole, that it cannot hold.

## What restricted means

Restricted data is kept and nothing else, as article 18(2) asks, from the moment the restriction
commits:

| What | While the data is restricted |
| --- | --- |
| [A command](#commands) that touches it | Refused |
| [A policy, a process step or a scheduled command](#reactions) that touches it | Waits as a dead letter, and runs once the restriction is lifted |
| [A query](#queries) | Leaves the rows out |
| [What a port answered, or a raw read returned](#what-a-port-answered-or-a-raw-read-returned) | Never reaches the handler |
| [Dead letters and subscriber failures](#dead-letters-and-subscriber-failures) | Stay sealed, and are kept |
| A projection or a rebuild | Goes on: storing is what a restriction keeps |
| [`forget` in a policy or a process](#a-forget-of-your-code) | Waits as a dead letter, and forgets once the restriction is lifted |
| `forget` on the app or from the CLI, [`redact`](/personal-data/correcting/) and the [export](/personal-data/exporting/) | Allowed. Someone asked for it, and the right of access holds |

The export lists the person's `restrictions` and, on each record, the fields one covers in
`restricted`.

### Commands

A command is refused with [`ProcessingRestrictedError`](/reference/errors/#processing_restricted)
(`PROCESSING_RESTRICTED`, the person's id in `personId`). `app.commands` throws it.

| It is refused | When |
| --- | --- |
| Before it runs, or before it is scheduled with a `delay` | Its payload names with `person` someone restricted as a whole, or its aggregate is that person |
| Before its handler runs, whoever the command is for | Its aggregate's events hold a field of a restricted category, or anything of a person restricted as a whole. The handler could hand it to a port: an order is not shipped to the address its customer contests |
| As its events are written | They touch a person restricted as a whole, or seal a field of a restricted category. So a command running when `restrict` commits stores nothing it decided after |

**With an `idempotencyKey`:**

- A refusal records nothing under the key, so the same request runs once the restriction is lifted.
- An answer already [remembered](/personal-data/forgetting/#remembered-answers) is not replayed
  while a restriction covers any category of anyone it names. It may quote any of their data. A
  command that names a [basis](#processing-restricted-data-anyway) that opens the restriction gets
  it.

### Reactions

These wait as a dead letter before the handler runs, with `errorCode: "PROCESSING_RESTRICTED"` and
the person in `person`:

- a policy whose event holds restricted data;
- a policy whose event is about a person restricted as a whole, by its `person` field or because its
  aggregate is the person, even if it carries none of their data;
- a process step whose event or [state](/personal-data/marking/#in-a-processs-state) holds
  restricted data;
- a scheduled command whose payload does;
- a reaction whose command is refused, even when its event names nobody: a policy on `Invited`, an
  event of the newsletter, that dispatches `registerCustomer` for the restricted customer;
- a reaction that [forgets](#a-forget-of-your-code) what a restriction covers.

These run:

- a policy on the runtime's own events, `PersonalDataForgotten` and the restriction events. They
  carry ids alone, and such a policy is there to tell the person;
- the notices to [recipients](/personal-data/recipients/). Disclosing restricted data to one is
  refused, as a command would be.

### A forget of your code

The `forget` a [policy or a process](/personal-data/retention/#end-of-purpose) receives waits, as the
retention does. The person asked you to keep their data, and nobody asked for this erasure but your
code.

| It forgets | It waits while the person has a restriction |
| --- | --- |
| The person as a whole | of any category, or of them as a whole |
| Some `categories` | of any of those, or of them as a whole |

- **It rejects with `ProcessingRestrictedError`** and the run fails, even if the handler catches the
  error. Nothing the run decided is stored. It is checked again as the run commits, so a person
  restricted meanwhile is not forgotten either.
- **It forgets once the restriction is lifted**, when the [lift](#what-a-lift-does) retries the dead
  letter. Discard the letter to call it off.
- **A process looks first at what happened meanwhile.** It handles the events that arrived while it
  waited, and then its deadline [if it is still
  due](/guides/dead-letters/#a-failed-process). A customer who reopened their account is not
  forgotten. A policy has nothing to look at: it forgets, as its event asked.
- **With `objection: true` it does not wait for `objection-pending`**: the forgetting is how you
  uphold the objection. It waits for any other ground.
- **To forget all the same**, export [`restricted`](#processing-restricted-data-anyway) from the policy
  or the process, with the basis that allows it. `erasure-exemption` does not: it never opens a
  restriction a person asked for.

A person who asks you to erase their data while restricted is another matter: call `forget` on the
app, or `bounda forget`, which never wait.

### Queries

A query leaves out every row of a person restricted as a whole, or in a category that a field of the
read model marked `.personal()` holds. The field marked [`.person()`](/personal-data/read-models/)
says whose the row is. [Restricted rows](/guides/read-models/#restricted-rows) shows how to write
such a query. On a read model with a field marked `.person()`:

| You read with | What happens |
| --- | --- |
| `table` | The statement itself leaves the rows out, so a page and a count are right |
| `client.get` and `client.all` | Put `client.unrestricted()` in the `WHERE`. It renders the condition for the basis the query names, so `LIMIT`, `OFFSET` and aggregates count only the rows the query may read |
| The same, without it | Refused with `ConfigurationError` before it runs |
| The same, when the statement lets a restricted row through anyway | The row is dropped from the answer |
| `client.raw` | Leaves the rows out only with `client.unrestricted()` in its SQL, and sees the fields sealed at rest as ciphertext, as a direct read of the table does |

**What your SQL must select.** Beside a field marked `.personal()`, or the query is refused with
`ConfigurationError`:

- the `.person()` field, which says whose the value is;
- the primary key too, beside a sealed field, which opens only in its own row, and beside one kept in
  the clear of a person a forgetting kept a key of, whose row says which key it is under.

**Right after `restrict`.** Queries read who is restricted from a copy kept beside the read models,
written from the stream as a projection is. Until the copy catches up, they may still read the rows,
so wait with `catchUpReadModels({ through })`.

### What a port answered, or a raw read returned

A port names whose data it returned with
[`returnsPersonalData`](/guides/calling-the-outside-world/#personal-data-a-port-returns). When one
of those persons is restricted, as a whole or in a category it names, the call throws
`ProcessingRestrictedError` before the handler sees the answer. So does `client.rawReadOf` in a
query.

### Dead letters and subscriber failures

- **Sealed.** `deadLetters.list` and `get` read the error text and the fields of a letter that names
  a restricted person as `null`, and say `restricted: true`. So do `subscriberFailures.list` and
  `get`.
- **Kept.** Keeping the data is what the person asked for. So a subscriber's last failure sealed
  under their keys stays past
  [`runtime.subscriberFailures.retention`](/reference/configuration/runtime/#subscriberfailuresretention),
  and a resolved letter that names them past
  [`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters), until the
  restriction is lifted. `bounda status` counts both.
- **Until nothing is left.** Once its person is forgotten, as a whole or in any category, the text
  no longer opens, and the restriction keeps it no longer. A letter that names them in the fields of
  a command a forgetting kept still stays.

### What a forgetting kept

- A command, a policy or a process step reads a field opened under a key a forgetting kept as
  `null`, as if it were forgotten. Those keys are never lifted, so nothing waits for them.
- A query reads such a value as `null`, and leaves its row out [when it holds no personal value in
  force](/personal-data/read-models/#what-a-forgetting-kept), unless it reads on
  `erasure-exemption`.

## Processing restricted data anyway

Article 18(2) allows it on four bases. Bounda never assumes one: the call names it, and the [access
log](/personal-data/access-log/) records it.

| Basis | Opens |
| --- | --- |
| `consent`, `legal-claims`, `protection-of-rights`, `public-interest` | Every restricted value, whether someone asked for the restriction or a forgetting kept it |
| `erasure-exemption` | What a forgetting kept under an exemption of article 17(3), for what that exemption serves. Never a restriction a person asked for |

`protection-of-rights` protects the rights of another person, and `public-interest` is an important
one.

**A query** takes `includeRestricted`. The queries its handler composes read on the same basis
unless they name their own:

```ts
await app.queries.invoicesOf({ customerId }, { includeRestricted: "erasure-exemption" });
```

**A command** takes `processRestricted`. It cannot be combined with `delay`, since a basis holds
when it is given:

```ts
await app.commands.correctAddress(payload, { processRestricted: "consent" });
```

**A policy or a process** declares the basis it runs on, in the policy's module or the process's
`index.ts`. The commands it dispatches carry it as `processRestricted`, except those with a `delay`, and its
[`forget`](#a-forget-of-your-code) does not wait. An unknown basis fails the start with
`ConfigurationError`:

```ts
export const restricted = "legal-claims";
```

A process writes its whole state again at every step, so one that names a basis writes back what a
forgetting kept of it. That stays restricted, until the same retention ends, and gives nobody a new
key. The same goes for what a step makes of it, as `` `Tax id ${state.taxId}` `` in a field of the same
category. A field of another category holds a copy of it as the forgetting left both: `null` where it
destroyed that category, restricted where it did not. What the person has given since is in force beside it, and so is the kept value
once they give it again, in a field of its category: the same text in a field of another, as a country
or a yes may be, leaves it kept.

A command is another matter. What it records of a value read on a basis is a new event of the app's,
[in force with a retention of its own](/reference/limitations/#restricted-rows).

**Dead letters and subscriber failures** open with the same option as a query:
`deadLetters.list(args, { includeRestricted })`, `deadLetters.get(id, { includeRestricted })`, and
`list` and `get` of `subscriberFailures`.

| What ran on a basis | What is recorded |
| --- | --- |
| A query | `restricted: { basis, persons, personCount }` in its access record: the restricted persons whose rows it read |
| A command | The restricted persons it read, as `operation: "command"`. Its events carry the basis in `metadata.restrictionBasis` |
| A policy or a process | Each run that opened restricted data, as `operation: "policy"` or `"process"` |

A basis is not a check that the processing is lawful. It says, on the record, why the code that
names it believes it is.

## Lifting a restriction

Article 18(3) asks that the person be told before their restriction is lifted. So `unrestrict` takes
how long before:

```ts
await app.unrestrict("c-42", { notice: "7d", ground: "accuracy-contested" });
```

| Option | What it does |
| --- | --- |
| `notice: "7d"` | Announces the lift now and lifts that long after. A policy on `ProcessingRestrictionLiftAnnounced` tells the person |
| `notice: "given"` | Lifts at once, for a person told already |
| `ground` | Lifts only that ground. Without it, every ground |
| `categories` | Lifts only those categories, from restrictions made on categories |

- **Refused with `ValidationError`:** a `notice` missing or not positive, and `categories` of a
  person restricted as a whole on a ground it lifts.
- **Nothing to lift** appends nothing and resolves without events.
- **The forget ledger is read first.** While it does not answer, `unrestrict` fails and a lift already
  announced waits ([restrictions and
  restores](/personal-data/restrictions-and-restores/#what-a-lift-commits-first)).

### The announcement

`ProcessingRestrictionLiftAnnounced` goes to the person's stream, and the lift is scheduled per
ground and category. The event holds:

- the grounds and categories it covers;
- `liftsAt`, when it lifts;
- `lifts`, each restriction it is to lift, named by the `ProcessingRestricted` that made it;
- `replaces`, the announcements whose place it takes.

When it comes due, the worker lifts those restrictions and no other, as whoever announced it.

### When it is announced or restricted again

| Before the lift comes due | What happens |
| --- | --- |
| You announce the same ground and category again | The new announcement takes the place of the one before. The lift comes when the last one says |
| You announce another ground or category | Its lifts are added beside those |
| You `restrict` on the same ground | Every lift announced on it is cancelled, and the event names them in `callsOff`. It is appended even when the person is restricted on that ground already |

### What a lift does

It appends `ProcessingRestrictionLifted`, with the grounds and categories lifted, in `lifts` each
restriction it lifted, and every restriction the person still has.

It also schedules a run of the worker that retries, in order, every `failed` dead letter the
restriction caused, each as [`app.deadLetters.retry`](/guides/dead-letters/#retrying-and-discarding)
would. The policies run, the processes resume and the scheduled commands are dispatched, without an
operator.

| A letter that | Then |
| --- | --- |
| Fails again for good | Stays `failed`, as that failure's letter, for the operator |
| Fails in a way worth retrying, a timeout or a store that does not answer | Stays as it was. The run is retried with the [retry settings](/reference/configuration/runtime/#retry) of policies |
| Is refused because the person is still restricted | Waits for the next lift |

## Reacting to a restriction

The three events are the runtime's own:

| Event | Type | Read model projection, under `projections/bounda/` |
| --- | --- | --- |
| `ProcessingRestricted` | `ProcessingRestrictedEvent` | `processing-restricted.ts` |
| `ProcessingRestrictionLiftAnnounced` | `ProcessingRestrictionLiftAnnouncedEvent` | `processing-restriction-lift-announced.ts` |
| `ProcessingRestrictionLifted` | `ProcessingRestrictionLiftedEvent` | `processing-restriction-lifted.ts` |

- **A read model** projects them to show the person as restricted where customer service looks.
- **A policy** reacts to them to tell the person, from
  `policies/bounda/<action>-on-processing-restricted.ts` and the others.
- **Every [recipient](/personal-data/recipients/)** that received data the change covers is told of
  each of the three by the runtime (article 19).

## From the command line

```sh
bounda restrict c-42 --ground accuracy-contested --category contact
bounda unrestrict c-42 --notice 7d --ground accuracy-contested
```

See [the CLI reference](/reference/cli/person/#bounda-restrict).
