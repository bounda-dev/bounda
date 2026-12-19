---
title: Recipients
description: Name who each port sends personal data to, and tell them when it is corrected or erased.
---

What a port sends out stays out: the mailing provider has the contact, the CRM has the address.
The GDPR calls whoever receives a person's data a recipient, and asks three things of the
controller about them: to tell each one of a rectification, an erasure or a restriction of the data
it received (article 19), to tell the person who they are when asked (article 19 and article
15(1)(c)), and to say where a transfer out of the European Economic Area goes and on what it rests
(articles 44 to 49).

Two modules say it. The **port** says what leaves: `sendsPersonalData`, the categories of personal
data its calls send, next to its interface, with the handlers that tell whoever received it. Each
**implementation** says who receives it: `recipient`, since the same port may reach one provider in
production, another after a change and nobody in memory.

```ts
// app/domain/customer/mailer.ts
import type { Port } from "./+types/mailer";

export interface Mailer {
  welcome(args: { email: string; idempotencyKey: string }): Promise<void>;
  erase(args: { personId: string; idempotencyKey: string }): Promise<void>;
  suppress(args: { personId: string; idempotencyKey: string }): Promise<void>;
  resume(args: { personId: string; idempotencyKey: string }): Promise<void>;
}

export const sendsPersonalData = { categories: ["contact"] } satisfies Port.SendsPersonalData;

export const onPersonalDataForgotten = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnPersonalDataForgottenArgs) =>
  mailer.erase({ personId: event.payload.personId, idempotencyKey });

export const onProcessingRestricted = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnProcessingRestrictedArgs) =>
  mailer.suppress({ personId: event.payload.personId, idempotencyKey });

// The person is told by the app; the provider has nothing to do until the lift.
export const onProcessingRestrictionLiftAnnounced = async (
  _args: Port.OnProcessingRestrictionLiftAnnouncedArgs,
) => {};

export const onProcessingRestrictionLifted = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnProcessingRestrictionLiftedArgs) =>
  mailer.resume({ personId: event.payload.personId, idempotencyKey });

// The corrected value reaches it as the app's own event does; the old one goes.
export const onPersonalDataRedacted = ({
  event,
  mailer,
  idempotencyKey,
}: Port.OnPersonalDataRedactedArgs) =>
  mailer.erase({ personId: event.payload.personId, idempotencyKey });

// The tenant was forgotten: every person whose data the port sent goes.
export const onTenantForgotten = async ({ persons, mailer }: Port.OnTenantForgottenArgs) => {
  for await (const personId of persons()) await mailer.erase({ personId });
};
```

```ts
// app/domain/customer/infrastructure/mailer/mailchimp.ts
import type { CreateImplementation } from "@bounda-dev/core";
import type { Port } from "../../+types/mailer";
import type { Mailer } from "../../mailer.ts";

export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
} satisfies Port.Recipient;

export const create: CreateImplementation<Mailer> = ({ env }) => mailchimpWith(env.MAILCHIMP_KEY);
```

```ts
// app/domain/customer/infrastructure/mailer/memory.ts
import type { Mailer } from "../../mailer.ts";

// Nothing leaves the app through it.
export const recipient = null;

export default {
  welcome: async () => {},
  erase: async () => {},
  suppress: async () => {},
  resume: async () => {},
} satisfies Mailer;
```

`sendsPersonalData` names the [categories](/personal-data/categories/) the port sends, whichever implementation
sends them. `recipient` names who receives them, as the person is told; its `kind`, a `processor` that
processes the data on the app's behalf (article 28), a `joint-controller` (article 26) or a
`third-party` with purposes of its own (article 4(10)); and its `country`, as an ISO 3166-1 alpha-2
code. The country says whether it takes a `safeguard` too, as [below](#a-transfer-by-its-country). A port of a read model may send personal data too, what its queries hand it.

Every implementation of a port that sends personal data exports `recipient`, and none of any other
port does: `bounda generate` refuses the file that does not, naming it. `null` says that nothing
leaves the app through it, as through one that keeps what it is sent in memory or writes it to the
app's own log, and makes nobody a recipient: its calls record no disclosure. It is your word, as the
rest is; the calls themselves are still held to [what a call is refused for](#what-was-disclosed).
A change of the implementation the [configuration](/reference/configuration/) chooses is so a change
of recipient, with no other edit: the new one is told of what it receives from then on, and the
earlier one [keeps being told](#who-is-told-and-how) of what it received, so keep its file while it
holds someone's data.

The six handlers are the port's, the same for every implementation, and are handed the
implementation the data went through. Five of them tell its recipient of one event of the person's
stream `bounda:<personId>`:
a [forgetting](/personal-data/forgetting/), a [restriction](/personal-data/restricting/), the announcement of
its lift, which article 18(3) asks be made before it, the lift, and a
[redaction](/personal-data/correcting/). The sixth, `onTenantForgotten`, tells it the whole tenant
was [forgotten](/personal-data/forgetting-a-tenant/), with `persons()` in place of a person. It receives the event, typed; `categories`, of those the
recipient received, the ones the event touches; for a forgetting, `retained`, those a [legal
obligation keeps](/personal-data/categories/) instead, which the recipient restricts rather than erases;
`presumed`, `true` when it is not known to hold the data but cannot be ruled out (see below);
`idempotencyKey` and `signal`, as a policy's; and the port, under its name. A handler that has
nothing to do with an event, as one whose provider has no notion of an announced lift, says so by
doing nothing: the generator types every handler, `.bounda/types.ts` fails to compile while the
module exports `sendsPersonalData` and lacks one of them, or while a method of the port answers
something other than a promise, naming the port and the event, and the app refuses to start on the
same, on `sendsPersonalData` without categories the app has, and on an implementation, chosen or not,
without a `recipient`, or with one that lacks a name, a kind, an ISO country or the safeguard its
country takes, or that has one where it takes none or any other field, such as
the `categories` of the port's `sendsPersonalData`.

## A transfer, by its country

The `country` of a `recipient` says what its transfer needs, under articles 44 to 49:

| `country` | `safeguard` |
| --- | --- |
| in the European Economic Area, the Åland Islands (`AX`) and the outermost regions of France (`GF`, `GP`, `MF`, `MQ`, `RE`, `YT`) included | none |
| one an adequacy decision covers whole (`ADEQUATE_COUNTRIES`), such as `CH`, `GB` or `BR` | none: the decision allows it (article 45) |
| `CA`, `JP`, `KR` and `US`, whose decisions cover some recipients alone (`PARTIAL_ADEQUACY`) | `"pipeda"`, `"appi"`, `"pipa"` or `"data-privacy-framework"`, in that order, once you verified the recipient is one of them; one of the next row otherwise |
| any other | `"standard-contractual-clauses"` (article 46(2)(c)), `"binding-corporate-rules"` (article 47), `"code-of-conduct"`, `"certification"` (article 46(2)(e) and (f)) or `"derogation"` (article 49) |

So Mailchimp in the United States rests on standard contractual clauses above, and here on the
decision for the organisations on the Data Privacy Framework List:

```ts
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "data-privacy-framework",
} satisfies Port.Recipient;
```

Writing it says you verified that Mailchimp is on the list, with a certification that covers the
data sent: Bounda cannot. What each of the four decisions leaves out, article by article, is in
[partial adequacy decisions](/personal-data/transfers/#partial-adequacy-decisions), and what those
for the Faroe Islands, Brazil and Israel do, in [what a decision for a whole country leaves
out](/personal-data/transfers/#what-a-decision-for-a-whole-country-leaves-out).

The types refuse any other combination, and so do the app when it starts and the record of
processing, saying what to write. The [record of
processing](/personal-data/processing-record/), `recipientsOf` and the exports name what each
transfer rests on, `adequacy` where the declaration has nothing to say, and beside a partial
decision its condition, which stays yours to keep true.

## What was disclosed

A recipient is told only of what it received. Each call a command, a policy, a process step or a
query makes to a port that sends personal data first records, in its own transaction, as disclosed
to the recipient of the implementation chosen the data of the port's categories the run had read:
the person, the port, the implementation, by its file name, the recipient as it declares it then,
with its country and safeguard, and the category, ids and names alone, never a value. What the run
read of other categories is not recorded: `sendsPersonalData` is the app's word for what the port
sends. A run that read nothing of anyone's, or only the ids, discloses nothing, nor does any call
through an implementation whose `recipient` is `null`, which the checks below hold all the same.

The same transaction refuses the call, before the port is reached, when the person's stream moved
past what the run read: a forgetting, a restriction, a lift or a redaction committed after the read
throws a `ConcurrencyError`, and the run is tried again on the data as it is now, as a command is
after a race. A query's data is the read model's, so its read is fenced by where the read model
stands: its checkpoint, or past the events after it that it does not project. One that lags behind
a forgetting or a redaction refuses the call until it projects it; a change it does not project,
such as a restriction, holds nothing up. The
transaction also refuses, with [`ProcessingRestrictedError`](/reference/errors/#processing_restricted), data a
restriction covers that the run names no [basis](/personal-data/restricting/#processing-restricted-data-anyway) for. So a
disclosure is either recorded before the event that tells its recipient commits, and the event
names it, or refused, never handed over unseen.

## Who is told, and how

Each of the six events names, in `recipients`, the recipients to tell, read in its own transaction
from what was disclosed: every `port` and `implementation` that data of the person in a category the
event touches went through, with those categories, `retained` and `presumed`. The event is the
outbox. A subscriber of its own, `recipients`, hands each one to the port's handler, with the
implementation the data went through, once at least and in the order of the
person's events, with the timeout, retries and back-off of the policies of the port's aggregate,
[`policies.timeout` and `policies.retry`](/reference/configuration/runtime/#policies); a handler that keeps failing is filed as a
[dead letter](/guides/dead-letters/) of kind `recipient`, its handler the port and the
implementation, `customer.mailer.mailchimp`, which
`app.deadLetters.retry` tells again and `discard` closes once the recipient was told by hand. A
recipient whose notice waits for a retry is handed none of its later ones meanwhile; the others are.

So a person whose data went to Mailchimp, and to Brevo once the configuration chose it, has both
told, each through its own implementation. The one the configuration no longer chooses is built, as
at start, the first time a notice needs it, within the handler's time, and closed when the app
stops: it keeps needing what its `create` reads, such as `MAILCHIMP_KEY`, and one that cannot be
built is retried, then filed, as a handler that fails. `bounda status` says how many persons' data
went through each and how many of its notices failed, so an implementation's file, and its
credentials, can go once both are none; but for one [presumed](#recipients-declared-late-renamed-or-removed)
to hold what no disclosure recorded, which counts no one. Each notice
handed out is recorded in the [access log](/personal-data/access-log/), as `recipientNotice`. A forgetting
removes the disclosures it forgot: its event keeps whom it told, and, in the same transaction, a
count by recipient keeps how many persons it took off each and of what, with no one named, which
the [tenant's export](/personal-data/handing-back-a-tenant/) hands back.

A notice of a restriction, a lift or a redaction that a later forgetting of the person as a whole
told the same recipient is superseded: it is not handed over, since it would only bring back what
the recipient had to erase, and the access log records it with `superseded: true`. So a dead letter
of a restriction outlives the person's forgetting, and retrying it afterwards changes nothing.

## Recipients declared late, renamed or removed

A port declared after the store already held events may have sent data no one recorded. The
recipient of the implementation the configuration chose then is presumed to hold every category the
port's declarations ever named, one the code names no
more or retired included, of every person whose data existed then: each event of theirs names it
with `presumed: true`, until a forgetting told it to erase them since, which one told before a
restore presumed it again does not do; and
the worker tells it, presumed, in order, of every forgetting, restriction, lift and redaction the
store recorded before it was declared, a batch of events per pass, while its later notices wait.
`bounda status` says so for as long as it lasts. What a presumed recipient holds is read from the
person's stream: while that stream holds an event a newer Bounda wrote, a forgetting, restriction,
lift or redaction of the person that would tell one fails with
[`SCHEMA_AHEAD`](/reference/errors/#schema_ahead), writing nothing, and what the worker would tell it
waits, giving up nothing, until that code runs. An implementation chosen later is presumed to hold
nothing, since all it is sent is recorded, and the first one stays presumed, but for [a restore
that loses its declaration](#disclosures-and-restores). When the first one's
`recipient` is `null`, no one is. If another implementation sent personal data before the port was
declared, deploy the declaration with that one chosen first.

A port renamed keeps what its recipients hold when the new one lists the old key, `"<aggregate or
read model>.<port>"`, in `sendsPersonalData.formerly`, and an implementation whose file is renamed
when its `recipient` lists the old file name in `formerly`:

```ts
// app/domain/customer/infrastructure/mailer/mandrill.ts, mailchimp.ts until now
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "standard-contractual-clauses",
  formerly: ["mailchimp"],
} satisfies Port.Recipient;
```

The app moves the disclosures to the new name when it
starts, an event that named the old one tells the new one, and a forgetting that told the old one
counts for the new one. Renamed to one the app declared already, the two are one recipient,
presumed to hold what either was: each event recorded after the rename, a forgetting of the tenant
included, tells it once, under the name it goes by now, of the categories the event touches that
were disclosed to it under either name, or that either declaration presumes it holds. A declaration
presumes only what the store held of a person when it was made, so one made before any event
presumes nothing. What the old one was still to be told of what
came before it was declared is told first, under the old name, of what its own declaration presumes
among the categories each event touches, with an `idempotencyKey` of that name's, and the store
joins the two declarations once neither has anything left to be told. Keep the old key in
`sendsPersonalData.formerly` until then: a start refuses, with a `ConfigurationError`, a port still to be
told of what came before it was declared that no port of the app declares or names in
`sendsPersonalData.formerly`, as its catch-up would never run. `bounda status` says which are still
catching up.

A port the app no longer declares, or an implementation whose file it no longer has, whose recipient
holds data is logged at start; whatever it should be told of is filed at once
as a dead letter with `ConfigurationError`, for an operator to add it again, or name it in the
`formerly` of what took it over, and retry the letter, or to tell the
recipient by hand and discard it. In a rolling deploy that adds an implementation or renames its
file, an instance of the previous code files such letters too, of what it is told meanwhile: retry
them once it has stopped.

## What a disclosure keeps

Each disclosure of a category of a person to a recipient is recorded with the implementation it went
through, by its file name, the recipient's identity then, its name, kind and country, and the
transfer it rested on then: out of the European Economic
Area, its safeguard, the article of the GDPR it rests on, the regime the data went to and any
partial adequacy decision. A later disclosure under the same identity and transfer moves only the
last time of the one recorded; one under another, through another implementation, the recipient moved
to another country, its
declaration resting on another safeguard, or a decision adopted for its country since, is recorded
beside it, from its own first time, so every transfer the person's data went through stays on the
record. Each is kept as it was: a change of the lists, a country that leaves or joins the area, an
article renumbered, a decision amended or struck down, leaves what each past disclosure rested on.
The kind and the transfer are what the GDPR says of it, so they are kept under its name, in the
disclosure's `laws`, with what any other law the app was under then said. A law the app declares
later says nothing of what was disclosed before: the disclosure is told without it.

So `recipientsOf`, the export and the tenant's export list a recipient once under each
implementation, identity and transfer, each under what allowed it when it was made, with its first and last time (articles 15(2)
and 30(1)(e)), and a forgetting counts the person under each of them for the [tenant's
export](/personal-data/handing-back-a-tenant/).

The storage's twenty-first version on SQLite, its twenty-second on PostgreSQL, keeps the
implementation with each disclosure and each count of [forgotten persons](/personal-data/handing-back-a-tenant/).
What a database recorded before it cannot say which one that was, so the migration starts both
tables again empty. A forget ledger's entries of disclosures written before go the same way: the
nineteenth version of its tables removes them. No other entry is touched, and one whose disclosure
the ledger cannot read for any other reason still fails the read.

The next version, the twenty-second on SQLite and the twenty-third on PostgreSQL, keeps each port's
declaration under the implementation chosen then. The migration starts that table again empty too, so
the first start after it presumes the implementation it chooses to hold what the store held, and
tells its recipient, presumed, of every forgetting, restriction, lift and redaction the store
recorded, those it was told of before included, each under a new `idempotencyKey`. Make that start
with the implementation that received the data chosen.

## Disclosures and restores

The first disclosure of each category of a person to a recipient under each implementation, identity
and transfer goes to the [forget ledger](/personal-data/forget-ledger/) before the port is called, with all three as they
are then, so a restore that loses it records it again at the next
reconciliation, with the transfer the ledger kept, unless a forgetting of that category came after
it. One the ledger does not take fails the call to the port with
[`FORGET_LEDGER_UNAVAILABLE`](/reference/errors/#forget_ledger_unavailable) before the port is reached.

The ledger does not keep which implementation a port was first declared with. So a copy taken before
that declaration loses who is [presumed](#recipients-declared-late-renamed-or-removed) to hold what
no disclosure recorded: the first start on it presumes the implementation chosen now, and one
presumed before is told only of what the ledger says it was disclosed. If the configuration chose
another since, start the restored app once with the first one chosen.

## Telling the person

`recipientsOf(personId)` on every `BoundaClient` lists the recipients of the person's data, as the
person may ask (article 19): those disclosed data of theirs, with the identity the port declared
then and when it was first and last recorded; those presumed to hold it; and, of each port, the one
its chosen implementation declares now, for a category the person has data of that it received none
of yet and may (article 15(1)(c) asks for those too). Each one with its `port`, its
`implementation`, `name`, `country` and, in `laws.gdpr`, its `kind` and its `transfer`, the
`safeguard` of one out of the European Economic Area, the `article` it rests on, the `regime` the
data goes to and the `partialAdequacy` it rests on, if any, or `null`: for one disclosed data, what
was [kept with the disclosure](#what-a-disclosure-keeps), so a recipient comes once under each
identity and transfer its disclosures of the person were recorded with; for one presumed or
declared, what its declaration says now. Then its `status`, `disclosed`, `presumed` or `declared`,
the `categories` concerned with their basis, in each one's `laws.gdpr`, and `declared`, `false` for a port or an implementation
the app no longer has. The [export](/personal-data/exporting/) lists the same as `recipients`. Each call is
recorded in the access log, as `recipientsOf`. From the command line:

```sh
bounda recipients c-42
bounda recipients
```

The first prints the person's as JSON; the second, every implementation of the ports that send
personal data, who receives what goes through it, how many persons were disclosed through it, whether
its recipient is still being told what came before it, and its failed notices (see
[the CLI reference](/reference/cli/declaration/#bounda-recipients)).
