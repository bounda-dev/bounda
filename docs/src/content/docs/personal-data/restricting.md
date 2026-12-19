---
title: Restricting processing
description: Keep a person's data and stop using it, until the restriction is lifted.
---

A person may ask that their data be kept but not processed for a while: the GDPR's restriction of
processing, article 18. `restrict` is on every `BoundaClient`, next to `forget`, and takes the
ground of article 18(1) the restriction rests on:

```ts
const restricted = await app.restrict("c-42", { ground: "accuracy-contested" });
await app.catchUpReadModels({ through: restricted });
```

| Ground | Article 18(1) | When |
| --- | --- | --- |
| `accuracy-contested` | (a) | the person contests the accuracy of their data, while it is verified |
| `unlawful-processing` | (b) | the processing was unlawful and the person asked to keep the data rather than erase it |
| `legal-claims` | (c) | the app no longer needs the data and the person needs it for a legal claim |
| `objection-pending` | (d) | the person objected under article 21(1), while the objection is weighed: only of a category on `public-task` or `legitimate-interests`, not for [direct marketing](/personal-data/forgetting/#after-an-objection), or `default` |

Without `categories` the person is restricted as a whole; `restrict("c-42", { ground:
"accuracy-contested", categories: ["contact"] })` restricts those [categories](/personal-data/categories/) alone,
as when the person contests one kind of data. A person may hold several restrictions at once, one
per ground, each with the categories it covers; restricting as a whole on a ground takes the place
of the categories restricted on it. In one transaction `restrict` records the restriction and
appends `ProcessingRestricted` to the stream `bounda:<personId>`, with the ground, the categories,
the [announced lifts](#lifting-a-restriction) it calls off and every restriction the person has
after it, ids and names alone, and it resolves like a command, so `catchUpReadModels({ through })` waits for the read models, and the Durable Object and
React Router wait for them themselves unless `consistency` is `"eventual"`. A restriction that adds
nothing appends nothing and resolves without events. An empty id, a ground the article does not
name, or categories that are empty or that the app does not have are refused with
`ValidationError`, and so is `objection-pending` of a category an objection under 21(1) is not
weighed for: one on another basis than `public-task` or `legitimate-interests`, or for
`direct-marketing`, whose objection weighs nothing. The person as a whole is held on it only while
every category of the app is weighed; otherwise it names the categories the objection reaches, and
the types refuse the call without them. `default`, which declares no basis, may be held. Since
the categories `objection-pending` takes depend on the ground, code that passes a ground held in a
variable narrows it first, `ground === "objection-pending" ? … : …`, as the types ask.

What a [forgetting kept under an exemption of article 17(3)](/personal-data/categories/) is restricted too,
without anyone asking: kept for what the exemption serves alone, and for nothing else, until its
retention ends.

## What restricted means

Restricted data is kept and nothing else, as article 18(2) asks. From the moment the restriction
commits:

- **Commands.** A command that touches a person restricted as a whole is refused with
  [`ProcessingRestrictedError`](/reference/errors/) (`PROCESSING_RESTRICTED`, with the id in
  `personId`) before it runs, and before it is scheduled when it has a `delay`: one whose payload
  names them with `person`, or whose aggregate is the person. So is one whose aggregate's events
  hold data the restriction covers, a field of a restricted category or anything of a person
  restricted as a whole, whoever the command is for, before its handler runs, since the handler
  could hand what it read to a port: an order of a restricted customer is not shipped to the
  address they contest. The store checks again, in the transaction that would write the events,
  that nobody they touch is restricted as a whole and that no field they seal is of a restricted
  category, so a command running when `restrict` commits stores nothing it decided after. `app.commands`
  throws the refusal; nothing is recorded under an `idempotencyKey`, so the same request sent once
  the restriction is lifted runs. An answer already [remembered](/personal-data/forgetting/#remembered-answers) under a key
  is not replayed either while a restriction covers anyone it names, any category of theirs
  included, since it may quote any of their data.
- **Reactions.** A policy whose event is about a person restricted as a whole, by its `person`
  field or because its aggregate is the person, though it carries none of their data, or whose
  event holds data a restriction covers, a step of a process whose event or [state](/personal-data/marking/#in-a-processs-state) does, and a
  scheduled command whose payload does, wait as a dead letter with `errorCode:
  "PROCESSING_RESTRICTED"` and the person in `person`, before the handler runs. So does a reaction
  whose command is refused, even when the event it handled names nobody: a policy on `Invited`,
  an event of the newsletter, dispatching `registerCustomer` for the restricted customer. A policy
  on the runtime's own events, `PersonalDataForgotten` and the restriction events, runs: they carry
  ids alone, and telling the person is what such a policy is for. So are the notices to
  [recipients](/personal-data/recipients/), and a disclosure to one of data a restriction covers is refused as a
  command would be.
- **Queries.** A query leaves out every row of a read model whose field marked
  [`.person()`](/personal-data/read-models/) names a person restricted as a whole, or restricted
  in a category a field of the read model marked `.personal()` holds, and every row holding a value
  under a key a forgetting kept ([What a forgetting kept](/personal-data/read-models/#what-a-forgetting-kept)). `table` leaves
  them out in the statement itself, so a page and a count are cut after. So does hand-written SQL,
  through `client.unrestricted()` in its `WHERE`: the condition on who is restricted, rendered for
  the basis the query names, so `LIMIT`, `OFFSET` and aggregates count only the rows the query may
  read. `client.get` and `client.all` refuse with `ConfigurationError`, before they run, a
  statement without it, and still drop from what it answers a row of a restricted person it let
  through. A sealed value names its person, so a statement need not select the `.person()` field;
  one that selects a field kept in the clear without it is refused with `ConfigurationError`, as is
  one that selects such a field of a person a forgetting kept a key of without the primary key,
  which tells which key the row's value is under. Nothing else opens a value of a restricted
  person: a direct read of the table and `client.raw` see ciphertext, and a statement through
  `client.raw` leaves restricted rows out only with `client.unrestricted()` in it. Queries read who
  is restricted from a copy kept
  beside the read models, written from the stream as a projection is, so a query right after
  `restrict` may still read the rows until the copy catches up: `restrict` resolves like a
  command, so `catchUpReadModels({ through })` waits for it. See
  [Queries](/guides/read-models/#restricted-rows).
- **What a port answered, or a raw read returned.** A call whose port's
  [`returnsPersonalData`](/guides/calling-the-outside-world/#personal-data-a-port-returns) names
  a restricted person, in a category their restriction covers or as a whole, throws
  `ProcessingRestrictedError` before the handler sees the answer, as `client.rawReadOf` does in a
  query.
- **Dead letters and subscriber failures.** `deadLetters.list` and `get` keep a letter that names a
  restricted person sealed, its error text and fields reading as `null`, and say `restricted: true`;
  so do `subscriberFailures.list` and `get`. A subscriber's last failure whose text is sealed under
  a restricted person is kept past
  [`runtime.subscriberFailures.retention`](/reference/configuration/#subscriber-failures) until
  the restriction is lifted, since keeping the data is what the person asked for, and so is a
  resolved letter that names them past
  [`runtime.deadLetters.retention`](/guides/dead-letters/#keeping-resolved-letters); `bounda status`
  counts both. Once the text no longer opens, its person forgotten since, as a whole or in any
  category, nothing of theirs is left in it, and the restriction keeps it no longer, unless a
  letter names them in the fields of a command a forgetting kept.
- **What a forgetting kept.** A command, a policy or a process step reads a field opened under a
  key a forgetting kept as `null`, as if forgotten: those keys are never lifted, so nothing waits
  for them, and the business goes on with the rest. A query leaves the row out unless it reads on
  `erasure-exemption`.

Projections keep storing, since storing is what a restriction keeps, and a rebuild replays every
event. `forget` and the export stay allowed: a restriction is not an erasure, and the right of
access holds. The export lists the person's `restrictions` and, on each record, the fields a
restriction covers in `restricted`; see [Exporting a person's data](/personal-data/exporting/).

## Processing restricted data anyway

Article 18(2) allows restricted data to be processed on the person's consent, for legal claims,
to protect the rights of another person, or for an important public interest. Bounda never assumes
one: the call names it, and the [access log](/personal-data/access-log/) records it.

| Basis | Opens |
| --- | --- |
| `consent`, `legal-claims`, `protection-of-rights`, `public-interest` | every restricted value, a restriction asked for or what a forgetting kept |
| `erasure-exemption` | what a forgetting kept under an exemption of article 17(3), for what that exemption serves, never a restriction a person asked for |

- A query reads restricted rows with `includeRestricted`: `app.queries.invoicesOf({ customerId },
  { includeRestricted: "erasure-exemption" })`. The queries its handler composes read on the same
  basis unless they name their own. Its record says `restricted: { basis, persons, personCount }`,
  the restricted persons whose rows it read.
- A command runs on restricted data with `processRestricted`: `app.commands.correctAddress(payload,
  { processRestricted: "consent" })`. Its events carry the basis in `metadata.restrictionBasis`, and
  the access log records the restricted persons it read, as `operation: "command"`. It cannot be
  combined with `delay`: a basis holds when it is given.
- A policy or a process declares the basis it runs on: `export const restricted = "legal-claims";`
  in the policy's module, or in the process's `index.ts`. Its runs on restricted data go ahead, the
  commands it dispatches carry the basis as `processRestricted`, and each run that opened
  restricted data is recorded as `operation: "policy"` or `"process"`. An unknown basis fails the
  start with `ConfigurationError`.
- `deadLetters.list(args, { includeRestricted })`, `deadLetters.get(id, { includeRestricted })` and
  the same option of `subscriberFailures.list` and `get` open what a restriction keeps sealed.

A basis is not a check that the processing is lawful: it says, on the record, why the code that
names it believes it is.

## Lifting a restriction

Article 18(3) asks that the person be told before their restriction is lifted. `unrestrict` takes
how long before:

```ts
await app.unrestrict("c-42", { notice: "7d", ground: "accuracy-contested" });
```

With a duration, it appends `ProcessingRestrictionLiftAnnounced` to their stream, with the grounds
and categories it covers, `liftsAt` and, in `lifts`, each restriction it is to lift, named by the
`ProcessingRestricted` that made it, and schedules the lift that long after, per ground and
category: a policy reacting to that event tells the person. Announcing the lift of a ground and
category again takes the place of the one announced before, which the event names in `replaces`,
so the lift comes when the last announcement says; one of another ground or category adds its own
lifts beside those. A `restrict` on the same ground before then cancels every lift announced on
it, names the announcements in `callsOff`, and is appended even when the person is restricted on
that ground already, since it is what calls the lift off. When it comes due, the worker lifts the
restrictions its announcement named and no other, as whoever announced it. With
`notice: "given"`, for a person told already, it lifts at once. Without `ground` it lifts every
ground, and with `categories` only those categories of restrictions of categories; categories of a
person restricted as a whole on a ground it lifts are refused with `ValidationError`, as is a
notice missing or not positive. Before it lifts or announces anything, and before the worker lifts
what an announcement scheduled, it commits what the forget ledger's stores hold of the person that
the database lacks, and waits while one of them does not answer
([restrictions and restores](#restrictions-and-restores)).

A lift appends `ProcessingRestrictionLifted`, with the grounds and categories lifted, in `lifts`
each restriction it lifted and every restriction the person still has, and schedules a run of the worker that retries, in order, every
`failed` dead letter the restriction caused, each as
[`app.deadLetters.retry`](/guides/dead-letters/#retrying-and-discarding) would, so the policies
run, the processes resume and the scheduled commands are dispatched, without an operator. A letter
that fails again for good stays `failed`, as that failure's letter, for the operator; one that
fails in a way worth retrying, a timeout or a store that does not answer, stays as it was and the
run is retried with the [retry settings](/reference/configuration/#retry) of policies; one refused
because the person is still restricted waits for the next lift. Nothing to lift appends nothing
and resolves without events.

The three events are the runtime's own: a read model may project them from
`projections/bounda/processing-restricted.ts`, `processing-restriction-lift-announced.ts` and
`processing-restriction-lifted.ts`, to show the person as restricted where customer service looks,
and a policy may react from `policies/bounda/<action>-on-processing-restricted.ts` and the others,
to tell the person; every [recipient](/personal-data/recipients/) that received data the change covers is told of
each of the three by the runtime (article 19). They are typed
`ProcessingRestrictedEvent`, `ProcessingRestrictionLiftAnnouncedEvent` and
`ProcessingRestrictionLiftedEvent`.

## Restrictions and restores

A restriction is in the [forget ledger](/personal-data/forget-ledger/) before it commits, as a forgetting is, under the
id and time its event will have, by the clock of the instance that was asked. It commits as it was
asked, whatever commits meanwhile: it stands beside a restriction of the same ground another
instance committed first, and calls off, with the lifts it found announced on its ground, those
announced by the time it commits, and the ledger keeps the restriction as its commit said it once
it reads that commit. One whose commit never happened, its process stopped in between, is
committed by the next reconciliation the same way. A restriction that would add nothing and call
off no announced lift writes nothing to the ledger.

The ledger keeps who asked for each change of restrictions, as `as` named them, as it does for a
[forgetting](/personal-data/forget-ledger/#what-the-runtime-does-with-it) and a redaction: in the restriction's entry before it
commits, and in the entry of every change once it reads its commit. A change committed later than its call names that actor in `metadata.actor`, as the call
would have: a restriction a lift or the reconciliation commits after its process stopped, a change
the reconciliation commits again after a restore, and one [applied again by
hand](/personal-data/ledger-upkeep/#keeping-the-ledger-short), over whoever applies it. An entry that names nobody, as one of a
change asked by nobody named, is committed again by nobody, or by whoever applies it by hand.

A lift and its announcement write nothing to the ledger before they commit: the ledger reads them
once committed. One whose commit never happened is not made again, after a stop or on a restored
copy: in doubt the person stays restricted, and whoever asked, left without an answer, asks again.
Before it lifts or announces anything, `unrestrict` commits what the ledger holds of the person
that the database lacks, in the store in force and in every [former one](/personal-data/ledger-upkeep/#moving-the-ledger), as
the reconciliation reads them: the restrictions, asked or read committed, and the lifts announced
it read committed. So does the worker's lift of an announcement come due. They count from then: a
lift takes the restrictions with the rest, an announcement names them, and a lift come due finds
the restriction of its ground that called it off or the announcement that put it off. A restored
copy whose worker runs before its reconciliation read the ledger, or while that reconciliation
fails, so lifts nothing by a lift that a restriction made since the copy called off, and no sooner
than an announcement made since put it off to. While any of those stores cannot be read, no
lift of any person commits, since whether a store holds anything of a person is known only by
reading it, and a lift announced there would otherwise stand over a restriction committed without
it: `unrestrict` fails with `ForgetLedgerUnavailableError`, and the lift come due waits, spending
none of its attempts and never given up for it, and is applied once every store answers, as the
error each round logs and `status().forgetLedger.held` show. A store that will not answer again
keeps it waiting until it is taken out of `formerForgetLedgers`
([moving the ledger](/personal-data/ledger-upkeep/#moving-the-ledger)). What the reconciliation leaves for newer code waits for it here too, committing nothing: an
entry of the person recording what only that code knows fails `unrestrict` with
`ForgetLedgerEntryAheadError`, and a change of their restrictions the database lacks that names a
category the app neither declares nor retires with `CategoryAheadError`; the lift come due waits
for either without spending an attempt. A `restrict` whose restriction a lift committed so and took, or announced the lift of,
before it could commit it itself asks it again, under a new id: adding wins. When a freeze of the
tenant refuses it then, it rejects with `TenantFrozenError` as any `restrict` during a freeze does,
and the reconciliation commits what it asked again once the freeze ends.

A restore of a copy taken before a restriction restricts the person again, and one taken before a
lift the ledger read lifts again the restrictions that lift named and no other, each change with
its id and time. No clock decides which: the reconciliation commits again every change the ledger
read committed that the copy lacks, in the order the ledger read them, then the restrictions it
holds only as they were asked: those whose commit it never read, and those it knows by the record
of their application by hand, or by a copy carried of them, that does not say it read them
committed. Each of those calls off the lifts announced it finds on its ground that do not name it,
as its commit may have, so it commits them only in a pass that read every store through, failed in
nothing and left none of the person's lifts announced to apply later: a lift announced before one
of them may lie in a store that did not answer, be the change the pass could not commit, or wait,
for code that knows what it records or, as a copy just made of it, until it is a minute old. Any
other pass leaves them to the next, [copying](/personal-data/ledger-upkeep/#keeping-the-ledger-short) them meanwhile as it
copies any entry it leaves. While a store does not answer, or such a lift waits for newer code, the
instances that run go on treating the person as unrestricted by them, as the error each round
logs, `status().forgetLedger.held` and its `waiting` show; take a store that will not answer again
out of the configuration ([moving the ledger](/personal-data/ledger-upkeep/#moving-the-ledger)). The person's restrictions and the lifts scheduled are then what the changes of
their stream say, in whatever order it holds them, so a copy beside a ledger that read every
commit as it returned ends as the database was: the same restrictions, by the same changes since
the same time, and the same lifts announced. One beside a ledger that read only some is
restricted on everything the database answered, and may be on more. A restriction committed again
after the lift that took it makes none of the rows that lift named, and one committed again after
a lift announced that names it leaves that lift standing, as it was announced once the restriction
had committed. One calls off again every lift its commit called off, a lift announced between its
request and its commit included, whichever of the two commits the ledger read first. Two
announcements of a ground
and category of which neither saw the other, as after a restore, both stand: the lift comes when
the later of the two says, of what both named.

An event committed again keeps its id and its time and tells anew what it found: the lifts
announced a restriction calls off (`callsOff`) and the restrictions a restriction or a lift leaves
the person with (`restrictions`) are those of the copy it is committed on, which may differ from
what the event of the same id said on the database the copy was taken of. So may the order of the
person's events.

A change the ledger holds from before changes named what they change, without `callsOff`,
`lifts` or `replaces`, is committed again in the shape of today's events. A restriction from then
calls off the lifts announced it finds on its ground, as any restriction committed again does; an
announcement from then names nothing, and lifts nothing when due, as on the database it was made
on; a lift from then, which took every restriction that matched it, takes those of its grounds and
categories made by its time, whichever change made them.

## From the command line

```sh
bounda restrict c-42 --ground accuracy-contested --category contact
bounda unrestrict c-42 --notice 7d --ground accuracy-contested
```

See [the CLI reference](/reference/cli/#bounda-restrict-and-bounda-unrestrict).
