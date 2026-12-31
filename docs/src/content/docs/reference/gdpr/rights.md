---
title: Correction, restriction and objection (articles 16 to 22)
description: "What Bounda does when a person has their data corrected, restricted or moved, or objects to its use, and what stays yours."
---

Articles 16 to 22 say what a person may have you do with their data besides handing it over.
[Erasure](/reference/gdpr/erasure/), article 17, has a page of its own. [Article
12](/reference/gdpr/access/#transparency-and-modalities-article-12) says how you answer any of them.

## Rectification (article 16)

The person has wrong data corrected, and incomplete data completed.

**What Bounda does**

- [`redact`](/personal-data/correcting/) seals the wrong value for good in the person's events,
  under a key let go at once. It reads as `null` from then on, in every copy restored from then on
  too. It appends `PersonalDataRedacted`.
- The same transaction clears what may quote the value. Snapshots and the remembered answers that name the person go,
  scheduled commands that hold it are cancelled and their dead letters removed, and error text that
  quotes it is sealed for good.
- Read models write over their copies, and those that projected the events reached are
  [rebuilt](#how-a-redaction-reaches-everything).
- Every recipient that received data of a category redacted is told.
- After a restore of an earlier copy, it is redacted again, once no [move of its
  event](/personal-data/how-a-correction-works/#after-a-restore) waits for the operator.
- `bounda redact <person> --from <file>` does it from a terminal, and
  [`expectRedacted`](/personal-data/testing/) checks in a test that the old value is readable
  nowhere.
- Each call is [recorded](/personal-data/access-log-changes/) in the
  access log, with how many events and fields it sealed, naming no one.

**What stays yours**

- The command that records the right value. Events are facts, so it is a new event of your own.
- Completing incomplete data, which is a command like any other.

### When a redaction is refused

A field `redact` cannot reach is refused before anything is sealed. Its transaction can refuse too,
once the [forget ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it) took its
intention, as when the event is gone by then. A redaction refused so is not applied later:

- The database commits the refusal, and no reconciliation on any instance applies the redaction past
  it.
- The intention is withdrawn in the ledger before you are told, so none applies it after a restore
  either.
- When the ledger does not take the withdrawal, `redact` fails with why the redaction was refused.
  It stays refused while the database stands. Only a reconciliation after a restore from a backup
  taken before the refusal may apply it, and calling `redact` again does not withdraw the first.
- Code before 0.6.0 does not read a withdrawal. An instance of it that reads the ledger afterwards,
  as one started on a backup taken before the upgrade does, applies the intention as it always did:
  see [upgrading to 0.6.0](/guides/releasing/#upgrading-to-060).

### How a redaction reaches everything

- **A value sealed for the person** is reached by what the stored event holds, in an event of a
  [retired type](/guides/retiring-events/#retiring-an-event-type) and in a field no longer marked
  too.
- **A value in the clear** is reached where the event's type marks it, named as the export gives it.
- **An event stored in an older shape** is written in its current one first, as the backfill would.
  While an instance of the previous code runs, `redact` seals instead [the stored fields the value
  comes from](/personal-data/correcting/). So a restore of a copy taken before the backfill rewrote
  the event redacts it again all the same.
- **A rebuild** is run by code that reads every type the redaction reached, never by an instance
  from before a deploy that added one. Code before 0.6.0 does not wait for it.

## Restriction (article 18)

The person has you keep their data and stop using it, for a while.

**What Bounda does**

- [`restrict(person, { ground })`](/personal-data/restricting/) takes one of the four grounds of
  18(1): `accuracy-contested`, `unlawful-processing`, `legal-claims` or `objection-pending`. It
  covers the person as a whole, or some categories.
- From then on the data is kept and nothing else, 18(2): see [what it
  stops](#what-a-restriction-stops-182).
- A call goes ahead only by [naming a basis of
  18(2)](/personal-data/restricting/#processing-restricted-data-anyway): consent, legal claims, the
  protection of another's rights, or public interest. The access log records it.
- What a forgetting kept under an exemption of 17(3) is restricted too. It opens only on those
  bases, or on `erasure-exemption`.
- [`unrestrict`](/personal-data/restricting/#lifting-a-restriction) takes a `notice` and announces
  the lift first, with `ProcessingRestrictionLiftAnnounced`, so a policy tells the person before it
  happens, 18(3). The reactions that waited run once it does.
- `bounda restrict` and `bounda unrestrict` do the same from a terminal.
  [`expectRestricted`](/personal-data/testing/) checks in a test that what the app hands out holds
  nothing restricted.
- Each `restrict` and `unrestrict`, and the lift the runtime makes once a notice runs out, is
  [recorded](/personal-data/access-log-changes/) in the access log with
  the ground, the categories and the event it appended, naming no one.

**What stays yours**

- Deciding that a ground applies.
- The message that tells the person of the lift.

### What a restriction stops, 18(2)

| What | While the restriction lasts |
| --- | --- |
| A command that would touch the data | Refused, with `ProcessingRestrictedError` |
| A policy or a process, one that forgets the person included | Waits as a dead letter |
| A query | Leaves the rows out, in the database itself, so no page or count holds them. That covers the SQL it runs through `client.get` and `client.all` |
| A dead letter that holds the data | Keeps it sealed |
| A disclosure to a recipient | Refused |
| The retention of the person, of a subscriber's last failure or of a resolved dead letter that holds their data | Waits, since keeping the data is what 18(1)(b) and (c) ask. A failure or a letter whose text no longer opens, its person forgotten, goes |

### While an objection is weighed, 18(1)(d)

`objection-pending` holds only the processing an objection under 21(1) reaches:

| Category | `objection-pending` |
| --- | --- |
| On `public-task` or `legitimate-interests`, not for direct marketing | Holds it |
| The default category, which declares no basis | Holds it |
| For direct marketing | Refused: 21(3) leaves nothing to weigh |
| Any other | Refused, in the types and at runtime |
| The person as a whole, while the app has a category refused above | Refused: it would restrict processing no objection reaches |

## Notification to recipients (article 19)

You tell whoever received the data of each rectification, erasure and restriction, and you tell the
person who those recipients are when they ask.

**What Bounda does**

- A port that sends personal data declares the categories it sends. Each of its implementations
  declares the [recipient](/personal-data/recipients/), with its name, kind and country, or that
  nothing leaves the app through it.
- Each call records what it discloses, and to whom.
- Every recipient is told of each forgetting, restriction, announced lift, lift and redaction of
  data it received, through handlers the port must export. It is told at least once, in order,
  through the implementation the data went through, even after the configuration chooses another. A
  notice that keeps failing becomes a [dead letter](/guides/dead-letters/).
- [`recipientsOf(person)`](/personal-data/recipients/#telling-the-person) and
  `bounda recipients <person>` list a person's recipients.
- The access log records each notice by the id of the event the recipient was told of, which ties it
  to the record of the change, naming no one.

**What stays yours**

- What each handler does at the recipient.
- What a port sends out without declaring it. Bounda takes it to be no personal data.
- Telling by hand the recipient of an implementation whose file is gone. A dead letter waits for
  you.
- Judging whether telling a recipient is "impossible or involves disproportionate effort". Bounda
  does not judge it: it tells every recipient that received the data.

### A port declared late

Its recipient is [presumed to
hold](/personal-data/recipients-over-time/#a-port-declared-late) what existed before,
in every category any of the port's declarations named and under every name it had. It is told of
the past too.

### When a tenant is forgotten

Every recipient of any of its persons' data is
[told](/personal-data/forgetting-a-tenant/#telling-the-recipients). That includes:

- those of disclosures a restored copy of the database lost, which the [forget
  ledger](/personal-data/forget-ledger/) keeps until then;
- when the ledger cannot be read, every recipient the restored copy has declared and the ones chosen
  now, presumed to hold the tenant's data;
- those of a port a start declared while the tenant was [frozen](/personal-data/freezing-a-tenant/)
  for its hand-back, whichever instance forgets it. The tenant key store's record, which every
  instance reads, holds that declaration until the thaw writes it.

## Portability (article 20)

The person takes their data to another controller, in a format a machine reads.

**What Bounda does**

- The [export](/personal-data/exporting/) is a structured JSON document. It names the version of its
  format first (`PERSONAL_DATA_EXPORT_VERSION`), so the controller who receives it can tell one
  format from another.
- Its `rights` list portability for the categories processed on `consent` or `contract`, or whose
  special data rests on `explicit-consent`, 20(1)(a).
- It holds more than article 20 asks, such as what the app derived. Each category's `sources` say
  which data came from the person.
- It keeps the rights of others, 20(4), as [15(4)](/reference/gdpr/access/#the-rights-of-others-154)
  does.

**What stays yours**

- Reading what Bounda cannot see of others' data.
- Sending the data directly to another controller, 20(2).

## Objection (article 21)

The person objects to some processing, and you stop it.

**What Bounda does**

- A category says in [`processedFor`](/personal-data/categories/#purposes-and-exemptions) whether it
  serves direct marketing, archiving in the public interest, scientific or historical research, or
  statistics. From that and the basis, the export's `rights` list each objection the person has.
- Once you uphold one, [`forget` with
  `objection: true`](/personal-data/forgetting/#after-an-objection) forgets the categories, recorded
  with `reason: "objection"`.

| Article | In `rights` | Categories | What to call |
| --- | --- | --- | --- |
| 21(1) | `objection` | On `public-task` or `legitimate-interests` | `restrict(person, { ground: "objection-pending", categories })` while you [weigh it](#while-an-objection-is-weighed-181d), then `forget` with `objection: true` if you uphold it |
| 21(2) and (3) | `objection-to-direct-marketing` | Processed for `direct-marketing`, whatever the basis | `forget(person, { categories })` at once: nothing is weighed |
| 21(6) | `objection-to-research-or-statistics` | Processed for `scientific-or-historical-research` or `statistics`, on any basis but `public-task` | `forget` with `objection: true` if it holds |

- **Direct marketing.** Objecting forgets the whole category, so keep in it only what is processed
  for direct marketing. One that an exemption of 17(3) would keep past a forgetting does not
  compile, so no objection leaves it processed.
- **Research on `public-task`** is the one exception 21(6) makes: a task carried out for reasons of
  public interest. Archiving in the public interest has no objection of its own.
- **An upheld objection keeps less.** 17(3) spares data from erasure, but does not allow processing
  what the person objected to, which 21(1) stops but for legal claims. So in a category an objection
  reaches, only a legal obligation or legal claims keep anything. What an earlier forgetting kept of
  it under another exemption goes too.

**What stays yours**

- Weighing your compelling legitimate grounds, and deciding whether an objection under 21(1) or
  21(6) holds.
- The derogations a Member State's law makes under 89(2) and (3).
- Telling the person of these rights, at the first communication at the latest, 21(4).
- Remembering the objection. After the forgetting, a new write of the category [is taken as any
  other](/personal-data/forgetting/#after-a-withdrawn-consent).
- Objecting by automated means in an information society service, 21(5).

## Automated decisions (article 22)

No one is subject to a decision made by a machine alone, with legal or similarly significant
effects, unless 22(2) allows it.

**What Bounda does**

- `bounda.personal-data.ts` must export [`automatedDecisions`](/personal-data/categories/), `{}` for
  none. The app does not compile without it.
- Each decision names its categories, its `logic`, `significance` and `consequences` in words for
  the person, whether it profiles, and its ground of 22(2): `contract`, `law` or `explicit-consent`.
- The export hands the person the decisions on categories they hold data of, with the right to human
  intervention of 22(3) for those on `contract` or `explicit-consent`.
- The record of processing lists them all.

**What stays yours**

- Making the decisions, and the human who reviews one.
- Letting the person express their view and contest it.
- The safeguards a law requires for a decision on `law`.
- Putting in place the measures you declare.
- Declaring every decision. Bounda cannot see one made in code and not declared.

### A decision on special data, 22(4)

- The category's [special data](/personal-data/categories/#special-categories-and-criminal-data)
  must rest on `explicit-consent`, 9(2)(a), or `substantial-public-interest`, 9(2)(g).
- The decision must say its `measures`: those that safeguard the person, in words for them.
- Any other condition, or no measures, does not compile, and the app refuses to start on it.
- The export hands the person the measures with the decision. The record of processing lists, for
  each decision, the special data it decides on and its measures.

A decision on any other category may say its measures too, those of 22(3).
