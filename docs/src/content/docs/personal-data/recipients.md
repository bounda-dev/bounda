---
title: Recipients
description: Name who each port sends personal data to, and tell them when it is corrected or erased.
---

A recipient is whoever receives a person's data from your app: the mailing provider that has the
contact, the CRM that has the address. Declare them on every port that sends personal data out. Bounda
then records what went to whom, and tells each one when the data is corrected, restricted or erased.

The GDPR asks three things of the controller about recipients:

| What it asks | Article | Where it is |
| --- | --- | --- |
| Tell each one of a rectification, an erasure or a restriction of the data it received | 19 | [Who is told, and how](#who-is-told-and-how) |
| Tell the person who they are, when asked | 19 and 15(1)(c) | [Telling the person](#telling-the-person) |
| Say where a transfer out of the European Economic Area goes, and on what it rests | 44 to 49 | [A transfer, by its country](#a-transfer-by-its-country) |

A port declared once the app already holds data, renamed or removed is in [Recipients that
change](/personal-data/recipients-over-time/).

## Declaring a recipient

Two modules declare it. The **port** says what leaves the app. Each **implementation** says who receives
it, since the same port may reach one provider in production, another after a change and nobody in
memory. A port of a read model may send personal data too: what its queries hand it.

### What the port sends

The port exports `sendsPersonalData` next to its interface: the [categories](/personal-data/categories/)
its calls send, whichever implementation sends them. Beside it go six handlers, which tell whoever
received the data what happened to it:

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
export const onTenantForgotten = async ({
  persons,
  mailer,
  idempotencyKey,
}: Port.OnTenantForgottenArgs) => {
  for await (const personId of persons()) {
    await mailer.erase({ personId, idempotencyKey: `${idempotencyKey}:${personId}` });
  }
};
```

### Who receives it

Each implementation exports `recipient`:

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

| Field | What it is |
| --- | --- |
| `name` | Who receives the data, as the person is told |
| `kind` | `processor`, which processes the data on the app's behalf (article 28); `joint-controller` (article 26); or `third-party`, with purposes of its own (article 4(10)) |
| `country` | Where it is, as an ISO 3166-1 alpha-2 code |
| `safeguard` | What the transfer rests on, when [the country takes one](#a-transfer-by-its-country) |
| `formerly` | The file names the implementation had [before a rename](/personal-data/recipients-over-time/#an-implementation-renamed) |

When the [configuration](/reference/configuration/) chooses another implementation, the recipient
changes with it. You edit nothing else. The new one is told of what it receives from then on, and the
earlier one [keeps being told](#when-the-configuration-chose-another-since) of what it received.

### When nothing leaves the app

An implementation that keeps what it is sent in memory, or writes it to the app's own log, exports
`null`:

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

Nobody is then a recipient, and its calls record no disclosure. That is your word, as the rest of the
declaration is. The calls themselves are still held to [what a call is refused
for](#when-a-call-is-refused).

### The handlers

The six handlers are the port's, the same for every implementation. Each is handed the implementation
the data went through.

| Handler | Tells the recipient of |
| --- | --- |
| `onPersonalDataForgotten` | A [forgetting](/personal-data/forgetting/) |
| `onProcessingRestricted` | A [restriction](/personal-data/restricting/) |
| `onProcessingRestrictionLiftAnnounced` | The announcement of its lift, which article 18(3) asks be made before it |
| `onProcessingRestrictionLifted` | The lift |
| `onPersonalDataRedacted` | A [redaction](/personal-data/correcting/) |
| `onTenantForgotten` | The [forgetting of the whole tenant](/personal-data/forgetting-a-tenant/#telling-the-recipients) |

The first five are about one person, whose stream `bounda:<personId>` holds the event.

| Argument | What it is |
| --- | --- |
| `event` | The event, typed |
| `categories` | Of the categories the recipient received, those the event touches |
| `retained` | For a forgetting alone: those a [legal obligation keeps](/personal-data/categories/) instead, which the recipient restricts rather than erases |
| `persons` | For `onTenantForgotten` alone: a function that lists the ids of the persons whose data went through the implementation |
| `presumed` | `true` when the recipient is [not known to hold the data](/personal-data/recipients-over-time/#a-port-declared-late), but that cannot be ruled out |
| `idempotencyKey`, `signal` | As a [policy's](/guides/policies/) |
| the port's name, such as `mailer` | The port |

A handler with nothing to do, as when the provider has no notion of an announced lift, says so by doing
nothing. It is still there.

### What is refused

| What is wrong | Who refuses it |
| --- | --- |
| An implementation of a port that sends personal data has no `recipient`, or one of any other port has it | `bounda generate`, which names the file, and the start of the app |
| The port exports `sendsPersonalData` and lacks one of the handlers | The compiler, in `.bounda/types.ts`, naming the port and the event, and the start of the app |
| A method of the port, or of an object it groups methods in, answers something other than a promise | The compiler, in `.bounda/types.ts` |
| The port holds a promise, a class or a built-in object, such as a `Map`: it holds methods and plain data, since no call to anything else is recorded | The compiler, in `.bounda/types.ts` |
| `sendsPersonalData` names no category, or one the app does not have | The start of the app |
| `recipient` lacks a name, a kind, an ISO country or the safeguard its country takes | The compiler, in `.bounda/types.ts`, and the start of the app |
| `recipient` has a safeguard where its country takes none, or any other field, such as the port's `categories` | The compiler, in `.bounda/types.ts`, and the start of the app |

The start checks every implementation, chosen or not.

## A transfer, by its country

The `country` of a `recipient` says what its transfer needs, under articles 44 to 49:

| `country` | `safeguard` |
| --- | --- |
| In the European Economic Area, the Åland Islands (`AX`) and the outermost regions of France (`GF`, `GP`, `MF`, `MQ`, `RE`, `YT`) included | None |
| One an adequacy decision covers whole (`ADEQUATE_COUNTRIES`), such as `CH`, `GB` or `BR` | None: the decision allows it (article 45) |
| `CA`, `JP`, `KR` or `US`, whose decisions cover some recipients alone (`PARTIAL_ADEQUACY`) | `"pipeda"`, `"appi"`, `"pipa"` or `"data-privacy-framework"`, in that order, once you verified the recipient is one of them. Otherwise one of the next row |
| Any other | `"standard-contractual-clauses"` (article 46(2)(c)), `"binding-corporate-rules"` (article 47), `"code-of-conduct"` or `"certification"` (article 46(2)(e) and (f)), or `"derogation"` (article 49) |

Above, Mailchimp in the United States rests on standard contractual clauses. Here it rests on the
decision for the organisations on the Data Privacy Framework List:

```ts
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: "data-privacy-framework",
} satisfies Port.Recipient;
```

- **Writing it says you verified it.** Here, that Mailchimp is on the list, with a certification that
  covers the data sent. Bounda cannot check that.
- **What a decision leaves out** is on the page about transfers, article by article: for [the four
  partial ones](/personal-data/transfers/#partial-adequacy-decisions), and for [the Faroe Islands,
  Brazil and Israel](/personal-data/transfers/#what-a-decision-for-a-whole-country-leaves-out).
- **Any other combination is refused** by the types, by the app when it starts and by the record of
  processing. Each says what to write.
- **Each transfer is named with what it rests on** in the [record of
  processing](/personal-data/processing-record/), in `recipientsOf` and in the exports. They say
  `adequacy` where the declaration has nothing to say. Beside a partial decision they give its
  condition, which stays yours to keep true.

### Under several laws

A recipient's `kind` and its `safeguard` are a law's words, as a [category's
basis](/personal-data/categories/#a-value-per-law) is. An app under one law gives each alone, as above.
An app under two laws or more can give the `kind` per law, under each law's name, with `otherwise` for
the laws not named, and always gives the `safeguard` so, never alone nor under `otherwise`: it is a
contract, or a decision, of [one law](/personal-data/categories/#what-rests-on-a-rule-of-one-law), and
clauses signed for one are none under another. In the United States, where the GDPR and [the UK
GDPR](/reference/uk-gdpr/#transfers) each take one, as [the FADP](/reference/fadp/#transfers) and [the
LGPD](/reference/lgpd/#transfers) do ([the CCPA](/reference/ccpa/#recipients) takes none, and has its own words for `kind`):

```ts
export const recipient = {
  name: "Mailchimp",
  kind: "processor",
  country: "US",
  safeguard: { gdpr: "data-privacy-framework", "uk-gdpr": "uk-us-data-bridge" },
} satisfies Port.Recipient;
```

Each law measures the recipient from its own territory, so each says whether its country takes a
safeguard:

- **A law answers for `safeguard` only where it takes one**: not for a country within its territory,
  nor for one it takes for adequate as a whole. A law that takes none there is not named, and every
  law that takes one is.
- **Where no law takes one, the recipient gives none.** Where one does and none is given, the
  refusal names the laws that take it.
- **Alone, a `kind` is every law's that has one**, so it compiles only when each of them admits it. A
  word only one of them has goes under that law's name.
- **Under one law the form per law is refused**, since alone the value says the same.

The compiler refuses the rest where the value is written, `.bounda/types.ts` says the same with the
implementation's name, and the app refuses to start on the same.

## What was disclosed

A recipient is told only of what it received, so Bounda records it. Each call that a command, a policy,
a process step or a query makes to a port that sends personal data first records, in a transaction of
its own, what is disclosed: the data the run had read, of the port's categories. A method the port groups
in an object, as `mailer.letters.send`, is a call to the port like any other. What a handler receives of
such a port is a read-only view of it, which `structuredClone` does not take: write nothing to it, and
copy what you need of its data.

It records ids and names alone, never a value:

- the person and the category;
- the port, and the implementation by its file name;
- the recipient as it is declared then, with its country and safeguard.

It does not record:

- what the run read of other categories: `sendsPersonalData` is your word for what the port sends;
- a run that read nothing of anyone's, or only their ids;
- a call through an implementation whose `recipient` is `null`;
- a call to what the port hands back, such as a client that `await mailer.connect()` answers. Only the
  call to `connect` is recorded, so give the port the method that sends.

What stays on the record when the recipient changes is in [What a disclosure
keeps](/personal-data/recipients-over-time/#what-a-disclosure-keeps).

### When a call is refused

A call is refused before the port is reached:

| When | It throws |
| --- | --- |
| A forgetting, a restriction, a lift or a redaction of the person committed after the run read their data | A [`ConcurrencyError`](/reference/errors/#concurrency_conflict). The run is tried again on the data as it is now, as a command is after a race |
| A restriction covers the data, and the run names no [basis](/personal-data/restricting/#processing-restricted-data-anyway) for it | A [`ProcessingRestrictedError`](/reference/errors/#processing_restricted) |
| The [forget ledger](/personal-data/recipients-over-time/#disclosures-and-restores) does not take the disclosure, which it is told of first | A [`ForgetLedgerUnavailableError`](/reference/errors/#forget_ledger_unavailable) |

So a disclosure is never handed over unseen. Either it is recorded before the event that tells its
recipient commits, and the event names it, or the call is refused.

**A query reads what its read model holds**, so what counts is how far the read model got. One that lags
behind a forgetting or a redaction refuses the call until it projects it. A change the read model does
not project, such as a restriction, holds nothing up.

## Who is told, and how

Each of the six events names, in its `recipients`, whom to tell: every `port` and `implementation` that
the person's data went through, in a category the event touches, with those categories, `retained` and
`presumed`. A worker hands each one to the port's handler, with the implementation the data went
through.

- **At least once, in the order of the person's events.** A recipient whose notice waits for a retry is
  handed none of its later ones meanwhile. The others are.
- **With the limits of a policy.** The timeout, retries and back-off are those of the port's aggregate:
  [`policies.timeout` and `policies.retry`](/reference/configuration/runtime/#policies).
- **On the record.** Each notice handed out is in the [access
  log](/personal-data/access-log/#recipients), as `recipientNotice`.

### When a handler keeps failing

The notice is filed as a [dead letter](/guides/dead-letters/) of kind `recipient`. Its handler is the
port and the implementation, such as `customer.mailer.mailchimp`. `app.deadLetters.retry` tells the
recipient again. `discard` closes the letter once you told the recipient by hand.

### When the configuration chose another since

A person whose data went to Mailchimp, and then to Brevo once the configuration chose it, has both told,
each through its own implementation. So keep an implementation's file, and its credentials, while its
recipient holds someone's data:

- The one the configuration no longer chooses still needs what its `create` reads, such as
  `MAILCHIMP_KEY`. It is built the first time a notice needs it, within the handler's time, and closed
  when the app stops.
- One that cannot be built is retried, then filed, as a handler that fails.
- [`bounda status`](/reference/cli/operations/#bounda-status) says how many persons' data went through
  each one, and how many of its notices failed. The file and the credentials can go once both are none.
- One [presumed](/personal-data/recipients-over-time/#a-port-declared-late) to hold what no disclosure
  recorded counts no one there, so those two numbers do not say it can go.

### When a later forgetting supersedes it

A notice of a restriction, a lift or a redaction is superseded when a later forgetting of the person as
a whole already told the same recipient. It is not handed over: it would only bring back what the
recipient had to erase. The access log records it with `superseded: true`.

So retrying a dead letter of a restriction changes nothing once the person was forgotten.

## Telling the person

`recipientsOf(personId)`, on every `BoundaClient`, lists the recipients of the person's data, as the
person may ask:

| `status` | Who it is | Name, country and transfer |
| --- | --- | --- |
| `disclosed` | One that received data of theirs (article 19) | As [kept with the disclosure](/personal-data/recipients-over-time/#what-a-disclosure-keeps). A recipient comes once under each identity and transfer its disclosures of the person were recorded with |
| `presumed` | One [presumed to hold it](/personal-data/recipients-over-time/#a-port-declared-late) | As its declaration says now |
| `declared` | The recipient of each port's chosen implementation, for a category the person has data of and it received none of yet (article 15(1)(c) asks for those too) | As its declaration says now |

Each recipient has these fields:

| Field | What it is |
| --- | --- |
| `port`, `implementation` | What the data went through, or would |
| `name`, `country` | Who it is and where |
| `status` | As above |
| `categories` | The categories concerned, each with its basis in its own `laws.gdpr` |
| `firstDisclosedAt`, `lastDisclosedAt` | When the first and the last disclosure were recorded; `null` unless `disclosed` |
| `declared` | `false` for a port or an implementation the app no longer has |
| `laws.gdpr.kind` | Its kind |
| `laws.gdpr.transfer` | `null` inside the European Economic Area. Otherwise its `safeguard`, the `article` it rests on, the `regime` the data goes to, and the `partialAdequacy` it rests on, if any |

Its `status` types the rest. A `presumed` or a `declared` recipient is told as its declaration says
now, so every law the tenant is under answers in its `laws`, and it has no dates. A `disclosed` one has
both dates, and its `laws` are those [kept with the
disclosure](/personal-data/recipients-over-time/#what-a-disclosure-keeps): a law the app declared
since is not among them.

The [export](/personal-data/exporting/) lists the same as `recipients`. Each call is recorded in the
[access log](/personal-data/access-log/), as `recipientsOf`. From the command line:

```sh
bounda recipients c-42
bounda recipients
```

- The first prints the person's recipients as JSON.
- The second prints every implementation of the ports that send personal data: who receives what goes
  through it, how many persons were disclosed through it, whether its recipient is still being told what
  came before it, and its failed notices. See
  [`bounda recipients`](/reference/cli/declaration/#bounda-recipients).

## How it works

- The event is the outbox. It reads whom to tell from the recorded disclosures, in its own transaction.
- A subscriber of its own, `recipients`, hands the notices out.
- The transaction that records a disclosure is the one that checks the person's changes and
  restrictions.
- A query's read is fenced by where its read model stands: its checkpoint, or past the events after it
  that it does not project.
- A forgetting removes the disclosures it forgot, and its event keeps whom it told. In the same
  transaction, a count by recipient keeps how many persons it took off each and of what, with no one
  named. The [tenant's export](/personal-data/handing-back-a-tenant/) hands that count back.
