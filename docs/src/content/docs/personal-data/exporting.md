---
title: Exporting a person's data
description: Everything the store holds about a person, with why it is kept and who received it, in one call.
---

A person may ask for a copy of everything you hold about them. One call answers it:

```ts
const exported = await app.exportPersonalData("c-42");
```

`exportPersonalData` is on every `BoundaClient` too: the app, the Durable Object through
`connect`, the `bounda` context of React Router. It answers what the store holds that names the
person, for them to take away, as the right of access and the right to portability ask. It holds
the whole export in memory: for a person with a long history, [stream it](#a-long-history).

```ts
{
  version: 4,
  personId: "c-42",
  exportedAt: "2026-03-01T10:00:00.000Z",
  position: 812,
  laws: {
    gdpr: {
      rights: [
        { right: "access", article: "15", categories: null },
        { right: "rectification", article: "16", categories: null },
        { right: "erasure", article: "17", categories: ["default", "profile", "newsletter"] },
        { right: "restriction", article: "18", categories: null },
        { right: "portability", article: "20", categories: ["profile", "newsletter"] },
        { right: "objection", article: "21(1)", categories: [] },
        { right: "objection-to-direct-marketing", article: "21(2)", categories: ["newsletter"] },
        { right: "withdraw-consent", article: "7(3)", categories: ["newsletter"] },
        { right: "human-intervention", article: "22(3)", categories: ["profile"] },
        { right: "complaint", article: "77", categories: null },
      ],
      withheld: [{ reason: "rights-of-others", article: "15(4)" }],
    },
  },
  categories: {
    default: { retired: false, holds: null, purposes: [], processedFor: [], sources: [],
      retention: "730d", held: true, keptUntil: "2028-02-28T10:00:00.000Z", restrictedUntil: null,
      laws: { gdpr: { basis: null, special: null, criminal: null, erasureExemptions: [] } } },
    profile: { retired: false, holds: ["identifiers"], purposes: ["Run the customer's account"],
      processedFor: [], sources: ["data-subject"], retention: "30d", held: true,
      keptUntil: "2026-03-30T10:00:00.000Z", restrictedUntil: null,
      laws: { gdpr: { basis: "contract", special: null, criminal: null, erasureExemptions: [] } } },
    newsletter: { retired: false, holds: ["identifiers"],
      purposes: ["Send the newsletter they signed up for"], processedFor: ["direct-marketing"],
      sources: ["data-subject"], retention: "730d", held: false, keptUntil: null, restrictedUntil: null,
      laws: { gdpr: { basis: "consent", special: null, criminal: null, erasureExemptions: [] } } },
    invoices: { retired: false, holds: ["identifiers", "purchases"],
      purposes: ["Keep the invoices tax law requires"], processedFor: [],
      sources: ["data-subject", { kind: "third-party", name: "Stripe" }], retention: "6y", held: true, keptUntil: "2032-02-28T10:00:00.000Z", restrictedUntil: null,
      laws: { gdpr: { basis: "legal-obligation", special: null, criminal: null,
        erasureExemptions: [{ exemption: "legal-obligation", article: "17(3)(b)" }] } } },
  },
  automatedDecisions: [
    { name: "payLater", categories: ["profile"],
      logic: "A score of the orders paid on time and the amount asked for",
      significance: "Whether the customer may pay an order a month after it arrives",
      consequences: "Without it, the order is paid when placed", profiling: true,
      laws: { gdpr: { ground: "contract" } } },
  ],
  restrictions: [
    { ground: "accuracy-contested", categories: ["invoices"], since: "2026-02-20T09:00:00.000Z" },
  ],
  recipients: [
    { port: "customer.mailer", implementation: "mailchimp", name: "Mailchimp", country: "US",
      laws: { gdpr: { kind: "processor",
        transfer: { safeguard: "data-privacy-framework", article: "45", regime: "US",
          partialAdequacy: {
            decision: "Commission Implementing Decision (EU) 2023/1795", celex: "32023D1795",
            covers: "organisations in the United States included in the Data Privacy Framework List of the US Department of Commerce",
            condition: "on the Data Privacy Framework List, with an active certification that covers the data transferred, human resources data or other, none of it journalistic material" } } } },
      status: "disclosed",
      categories: [{ name: "profile", laws: { gdpr: { basis: "contract" } } }],
      firstDisclosedAt: "2026-02-01T09:00:00.000Z", lastDisclosedAt: "2026-02-20T09:00:00.000Z",
      declared: true },
  ],
  stores: [
    { store: "tenant-keys", readModel: null, location: "ch",
      laws: { gdpr: { transfer: { safeguard: "adequacy", article: "45", regime: "CH",
        partialAdequacy: null } } } },
  ],
  redactions: [
    { eventId, at: "2026-02-21T09:00:00.000Z", events: [{ id, fields: ["phone"] }] },
  ],
  events: [
    { id, type: "CustomerRegistered", aggregateType: "customer", aggregateId: "c-42",
      version: 1, position: 17, timestamp, data: { email: "ana@example.com", phone: null },
      categories: { email: "default", phone: "default" }, restricted: [],
      redacted: ["phone"] },
    { id, type: "OrderPlaced", aggregateType: "order", aggregateId: "o-9",
      version: 1, position: 40, timestamp,
      data: { billingAddress: "1 Main St", deliveryNote: "ring twice" },
      categories: { billingAddress: "invoices", deliveryNote: "profile" },
      restricted: ["billingAddress"], redacted: [] },
  ],
  scheduledCommands: [
    { commandId, type: "RemindCustomer", executeAt, data: { email },
      categories: { email: "default" }, restricted: [] },
  ],
  deadLetters: [
    { id, kind: "policy", handler: "customer.welcomeOnCustomerRegistered",
      errorMessage: "no mailbox for ana@example.com", errorStack, data: {}, categories: {},
      restricted: ["errorMessage", "errorStack"] },
  ],
  subscriberFailures: [
    { subscriber: "projection:customerDirectory", eventId, eventType: "CustomerRegistered",
      errorMessage: "cannot index ana@example.com", errorStack,
      restricted: ["errorMessage", "errorStack"] },
  ],
  answers: [
    { idempotencyKey: "confirm-7", expiresAt,
      outcome: { rejected: "NotYet", message: "ana@example.com cannot be confirmed yet",
        aggregateType: "customer", aggregateId: "c-42" },
      restricted: ["outcome"] },
  ],
  readModels: {
    customerDirectory: [
      { key: "c-42", data: { email: "ana@example.com" }, categories: { email: "default" },
        restricted: [] },
    ],
    orderSummary: [{ key: "o-9", data: {}, categories: {}, restricted: [] }],
  },
}
```

`version` comes first, the version of the export's format, `PERSONAL_DATA_EXPORT_VERSION` from
`@bounda-dev/core`, so a program that reads exports learns which format it holds before anything
else: a release that changes what a section holds, or adds one, numbers a new version. An export
without it was written before Bounda numbered the format. Version 2 lists each recipient disclosed
data with the transfer [kept with the disclosure](/personal-data/recipients/#what-a-disclosure-keeps), once under each
transfer, where version 1 derived it as the export was written. Version 3 says of each category
whether it is [`retired`](/personal-data/changing-the-declaration/#retiring-a-category). Version 4 names the `implementation` of the port
each recipient receives the data through, says what each category [`holds`](/personal-data/categories/#what-a-category-holds),
and keeps apart, in `laws`, what each [law the app is
under](/personal-data/categories/#the-laws-the-app-is-under) says: of the export as a whole right after its `position`, and
of a category, a decision, a recipient or a store in its own.

The export says everything article 15(1) of the GDPR asks besides the data, from what the app
declares, so nothing has to be written by hand next to it:

| Article 15(1) | In the export |
| --- | --- |
| (a) the purposes | each category's `purposes` and `processedFor`, with its `laws.gdpr.basis` and, for special or criminal data, its `special` condition or `criminal` authority beside it |
| (b) the categories of data | `categories`, with what each `holds`, and the category of each field of every record |
| (c) the recipients, and (15(2)) the safeguards of a transfer out of the EEA | `recipients` and `stores`, each with its `laws.gdpr.transfer` |
| (d) how long it is kept, or the criteria | each category's `retention`, `keptUntil` and `restrictedUntil`, and the `laws.gdpr.erasureExemptions` that keep it past erasure |
| (e) the rights to rectification, erasure, restriction and objection | `laws.gdpr.rights` |
| (f) the right to complain to a supervisory authority | `laws.gdpr.rights`, `complaint` |
| (g) the source of data not collected from the person | each category's `sources` |
| (h) automated decisions, profiling included | `automatedDecisions`, with their `measures` on special categories of data |

`categories` describes every category of the app: the kinds of data it
[`holds`](/personal-data/categories/#what-a-category-holds), `null` for the default category, which does not say; its `purposes`, those among them the GDPR has
[rules for](/personal-data/categories/#purposes-and-exemptions), `processedFor`, and its `sources`, none for the default
category; whether the app [`retired`](/personal-data/changing-the-declaration/#retiring-a-category) it, collecting nothing in it any more;
in `laws.gdpr`, its `basis`, `null` for the default category, which declares none, its
[`special`](/personal-data/categories/#special-categories-and-criminal-data) categories of data, the `kinds` among those it
holds that article 9(1) lists, with their condition of article 9(2), and the authority it processes `criminal` data under, each `null` when it holds none,
and the `erasureExemptions` that keep it past their erasure, each with its point of article 17(3),
none when erasure reaches it; how long it is kept after their last activity, its `retention`, `null` when
nothing forgets it for inactivity; whether
the runtime `held` data of theirs in it when the export began, a key of theirs in force or kept; for
them, `keptUntil`, when the retention forgets what they hold of it unless they are active again
before, the earlier of the category's own retention and the default one's, which forgets them as a
whole, and the category's own for one an exemption keeps past it, `null` when nothing forgets it or
they hold none; and, for a category an exemption kept past a forgetting, when what was kept goes,
`restrictedUntil`. While they are [restricted](/personal-data/restricting/), the retention waits
for the restriction to be lifted, as `restrictions` shows, so either date is when it goes at the
soonest. Every record lists the category of each field of its `data` in `categories`. An event's
record holds the fields its type marks now and every other field the store holds sealed for the
person, a field held sealed under the category its envelope names and one in the clear under the
one its marks give: an event of a [retired
type](/guides/renaming-events/#retiring-an-event-type) or aggregate, the state of a retired
process, or a field its type no longer marks, still holds their data, and what the marks the store
recorded for it mark is listed as a field its type marks. A scheduled command's record and a scheduled dead letter's hold their payload the
same way: the fields its command marks now, and every other field it holds sealed for the person,
of a command the app no longer has too, each under the category its envelope names.

`laws.gdpr.rights` lists their rights, each with its article and the categories it reaches, `null` for all of
their data, from the basis each category declares: access, rectification, restriction and the
complaint to a supervisory authority always; erasure for every category but those an
[exemption](/personal-data/categories/) of article 17(3) keeps; objection for those processed on `public-task` or
`legitimate-interests` (article 21(1)), an empty list when none is; the objection to direct
marketing for those processed for it (21(2)), and the objection to research or statistics for those
processed for `scientific-or-historical-research` or `statistics` on any basis but `public-task`
(21(6)), each only when it reaches one; portability for those on
`consent` or `contract`, or whose special data rests on `explicit-consent` (article 20(1)(a)), the
withdrawal of consent for those on `consent` or whose special data rests on `explicit-consent`
(article 7(3)), and human intervention for the categories of an automated decision on a `contract`
or `explicit-consent` (article 22(3)), each only when it reaches one. `automatedDecisions` are the
decisions [`bounda.personal-data.ts` declares](/personal-data/categories/) on a category they hold data of, with their
`measures` when they declare them and their `ground` in `laws.gdpr`.

`restrictions` are the [restrictions](/personal-data/restricting/) the person asked for and has not had
lifted, one per ground, with the categories each covers, `null` for the person as a whole, and
since when; a lift announced is among `events`, as `ProcessingRestrictionLiftAnnounced` with
`liftsAt`. Restricted data is still in the export, since the right of access holds: every record
says in `restricted` what of it a restriction covers, the fields of `data` of a restricted
category, or kept under an erasure exemption, or every one for a person restricted as a whole, and
`errorMessage` and `errorStack`, or an answer's `outcome`, while any restriction holds, since an
error's text or a rejection's message may quote any of their data.

`recipients` are the [recipients](/personal-data/recipients/) of their data, as `recipientsOf` lists them: each
one disclosed data of theirs, presumed to hold it, or declared for a category of theirs, with the
categories concerned and their basis, its country and, in `laws.gdpr`, its `kind` and the
`transfer` sending it data is, `null` inside the European Economic Area: its safeguard, or
`adequacy` for a country an adequacy decision covers whole, the article it rests on, the legal
regime the data goes to and, when the safeguard names a [partial adequacy
decision](/reference/configuration/#partial-adequacy-decisions), that decision as
`partialAdequacy`, as article 15(1)(c) asks.

`stores` are the stores the app keeps out of the jurisdiction `storage` declares and of the
European Economic Area, as article 15(2) asks: a read model that holds personal data
(`read-model`, with its name), the master key, the tenant's key, or the forget ledger, with its
`location` and, in `laws.gdpr`, the `transfer` keeping it there is: the `safeguard` that allows it,
or `adequacy` for a country an adequacy decision covers whole, the `article` it rests on, the
`regime`, the legal regime the store is under as
[`regimeOf`](/reference/configuration/#data-location) names its location: a store in `"fedramp"` is
under `"US"`, and `partialAdequacy`, the partial adequacy decision it rests on or `null`. It is
empty while every store is kept where `storage` is. See [stores in another jurisdiction](/personal-data/keys/#stores-in-another-jurisdiction).

`redactions` are the [redactions](/personal-data/correcting/) of their data, in the order they
were made, each with the id of its `PersonalDataRedacted`, when, and the events and fields it
sealed, named as the code that exports reads them
([across releases](/personal-data/correcting/#redactions-across-releases)), never a value: every event says in `redacted` which fields of its `data` a redaction
sealed, and those read `null`.

`position` is the head of the stream when the export began. `events` are every event up to it that
names the person, by its field marked `person` or its aggregate's id, in position order, the events
of their own stream `bounda:<personId>` included; `data` holds
the fields marked `personal` of that event, opened, and nothing else of its payload, so an event
without such fields has an empty `data`. A process's lifecycle event names the person [its state
names](/personal-data/marking/#in-a-processs-state), and its `data` holds the personal fields of that state. `scheduledCommands` are the commands waiting to run
whose payload holds personal fields of theirs, with `commandId` the id the dispatch answered or,
for one the runtime scheduled itself, the scheduler's key, each with the same `data`, under its
command's current name and in its [current shape](/personal-data/marking/#in-a-commands-payload).
`deadLetters` are the handler runs that gave up and name the person: work about them or that read
their data, whose `errorMessage` and `errorStack` are encrypted with their keys and come out
opened, and the scheduled commands whose payload holds their fields, with its `data`.
`subscriberFailures` are the last failures of the subscribers on an event that names them, or
whose delivery read their data, kept with their error text encrypted with their keys (see
[observability](/reference/observability/#error-text)), opened. Text encrypted under someone else
too is held back, as [someone else's data](#someone-elses-data) says.
`answers` are what the commands dispatched with an idempotency key that concern them answered, as
long as each is [remembered](/personal-data/forgetting/#remembered-answers) and opens, opened, in the order the store files
them. Scheduled commands come in the order of the scheduler's keys, and dead letters in the order
of their ids. After `forget`, the person's events and letters are still theirs, and every field and error text
reads as `null`, as a handler reads it. `readModels` has an entry for every read model with a field marked
[`.person()`](/personal-data/read-models/): the rows whose person field holds the id, each
with its primary key as `key`, so the person can tell them apart, and its fields marked
`.personal()` as `data`, read through the read model's own storage, which may be another
adapter's, in pages by primary key, so a projection that writes a row meanwhile cannot make
another skip or repeat. An empty id is refused with `ValidationError`.

What the export says of the person holds for all of it: their restrictions, their redactions and
what a forgetting left. The events stop at `position`, and every other store is read page by page
as it stands when its turn comes, each page by a key no write changes, so nothing is skipped or
handed out twice. When the export has read everything, it reads the person's own stream
`bounda:<personId>` again: had they been forgotten, restricted, lifted or redacted since it began,
the marks it read could be wrong. `exportPersonalData`, which has handed nothing out yet, reads
them again, up to `runtime.commands.concurrencyRetries` more times, as a command does, each
reading recorded in the access log; after those it rejects with `ConcurrencyError`
(`CONCURRENCY_CONFLICT`), as a [streamed export](#a-long-history) does at once, and an export
started again reads the person as they are then.

Only what is marked comes out, and that is the limit to know: a field left unmarked is not
personal data to Bounda, so the rest of `OrderPlaced` is the order's and stays out; a read model
without a person field is a view Bounda cannot tell is about anyone, and whatever a port sent out
is at the mailing provider or the search index, which `recipients` names. An app that owes a person
more than their marked fields takes this export and adds what it knows from its ports. An event stored before its
type marked its fields is found once the [backfill](/personal-data/marking-later/) has sealed it.

## Someone else's data

Article 15(4) asks that the copy not adversely affect the rights and freedoms of others. A field
marked `personal` is the data of the person its event, state, command or row names: the app
declared it so, and the export hands it to them. A field that holds someone else's data, a note
that names a friend, is the app's to model, with an event of that other person's own.

Text the app's code wrote is another matter: an error a handler threw, or a rejection a command
remembered, may quote whatever the work read, and Bounda knows whose data that was. A dead letter's
error text, and a subscriber's last failure's, is encrypted under the keys of everyone whose data
the work read: the person its event names, the one its process state names, those whose aggregates
the commands it dispatched loaded, those whose rows a projection read through its `table`,
sealed or in the clear, and those a [port's answer](/guides/calling-the-outside-world/#personal-data-a-port-returns)
or a raw read named. The
letter names them in `person`, `statePerson` and `readPersons`, the failure in `person` and
`readPersons`. A remembered rejection is encrypted under everyone whose data the state it was
decided on held, those its ports' answers named, and the person the command touches. Each of them finds the record in their
export and in a [restriction](/personal-data/restricting/) or a [redaction](/personal-data/correcting/)
of theirs, and the text opens only while every one of them holds their keys, so forgetting any of
them makes it unreadable.

A value encrypted under the person alone comes out as theirs. One encrypted under someone else too
may quote them, so the export holds it back: it reads `null`, and its record says which fields, and
why, in `withheld`. A dead letter or a failure holds back its `errorMessage` and `errorStack`, an
answer its `idempotencyKey` and `outcome`:

```ts
withheld: [
  { field: "errorMessage", reason: "rights-of-others" },
  { field: "errorStack", reason: "rights-of-others" },
]
```

The article that asks for each reason is in the export's `laws.gdpr.withheld`, once for the whole
document.

A value that no longer opens, because someone it is encrypted under was forgotten, reads `null`
with nothing held back: there is nothing left to hand over. Whether handing a value over would
adversely affect the other person is the controller's to weigh, and it must never end in refusing
the person everything. To weigh it, `includeWithheld` opens those values, still named in
`withheld`:

```ts
const review = await app.as("dpo").exportPersonalData("c-42", { includeWithheld: true });
```

`streamPersonalData` takes the same option, as do
[`personalDataExportResponse`](/guides/react-router/#exporting-a-persons-data) and
[`bounda personal-data export --include-withheld`](/reference/cli/#bounda-personal-data-export-and-bounda-forget-person).
The [access log](/personal-data/access-log/) records `includeWithheld`, and names, after the person,
everyone else whose data the values it opened may quote; a value opened of someone whose processing
is [restricted](/personal-data/restricting/) is named in its record's `restricted` too. Never hand such an export to the person as
it is: hand them the one without it, and what the controller decided to release.

What a port answers, or a projection reads through `client.raw`, Bounda cannot read, so the code
that has it says whose it is. A port says it in its module's `returnsPersonalData`, required of
every port whose calls answer what can hold text (see [personal data a port
returns](/guides/calling-the-outside-world/#personal-data-a-port-returns)); a projection or a query
says it after a raw read with `client.rawReadOf`:

```ts
export const project = async ({ event, client }: Projection.Args) => {
  const rows = await client.raw.execute({
    sql: "SELECT member_id, name FROM members WHERE referred_by = ?",
    args: [event.aggregateId],
  });
  await client.rawReadOf(rows.rows.map((row) => String(row.member_id)));
  // ...
};
```

`rawReadOf` takes the person ids, and `{ categories }`, those of the fields the read model marks
`.personal()` when left out; one that marks none names them, or it throws `ConfigurationError`, as
it does for a category the app does not have. In
a projection, what it throws is then encrypted under those persons too, under the key a value of
theirs of each category is written under, so one forgotten in it reads as forgotten. In a query,
the access log names them, and a restricted person throws `ProcessingRestrictedError` unless the
query asks with `includeRestricted`; a raw statement over the query's own read model with
`client.unrestricted()` in its `WHERE` reads none of their rows to begin with. What the code does
not declare, Bounda cannot see: text built
from it comes out as the person's, and is the controller's to read before handing an export over.

## A long history

`streamPersonalData` hands out the same export a part at a time, as it reads it, a page of records
at most held at once, whatever the person's history: years of events, many streams, large read
models, on a request handler or a Durable Object alike. It is on every `BoundaClient`.

```ts
for await (const part of await app.streamPersonalData("c-42")) {
  if (part.kind === "header") console.log(part.header.position);
  if (part.kind === "event") console.log(part.event.type);
}
```

The first part is the `header`, everything of the export but its records, and `readModels`, the
read models whose rows follow. Then come the records, a part each, in the order and the sections
of the export: `redaction`, `event`, `scheduledCommand`, `deadLetter`, `subscriberFailure`,
`answer`, and `row`, with its `readModel`, the read models in the header's order. The promise resolves once the header
is read, so a refusal, an empty id or a [forgotten tenant](/personal-data/forgetting-a-tenant/), rejects before
anything is handed out; a later one, the `ConcurrencyError` of a person changed meanwhile, rejects
the reading. A page is read only when the reader asks for the parts that follow, so a slow reader
holds nothing more.

`personalDataExportJson(parts)` writes the parts as the JSON document `exportPersonalData`
answers, the text `JSON.stringify(exported, null, 2)` writes of it, as a `ReadableStream` of
bytes: a body for a response or a file. It reads a part only when the stream is read, and
cancelling the stream closes the parts. When a part rejects, the stream errors where the document
was cut, so whoever reads it finds it is not valid JSON, never a shorter export that looks whole.

```ts
import { personalDataExportJson } from "@bounda-dev/core";

const body = personalDataExportJson(await app.as("dpo").streamPersonalData("c-42"));
await pipeline(Readable.fromWeb(body), createWriteStream("c-42.json", { mode: 0o600 }));
```

The [access log](/personal-data/access-log/) records a streamed export twice, both records with the same
`exportId`: `started` before its header is handed out, and once its reading ends, with how many
records of each kind it handed out by then: `ok` at the end, `failed` when a part rejected, and
`cancelled` when the reader stopped first, as `for await` does on `break` and a response body does
when the client goes away. An export whose reader neither reads to the end nor stops it, a `for
await` left hanging or an iterator dropped, or whose process dies on the way, still has its
`started` record: alone, it says the export may have handed out anything up to the whole.

Every host streams it: the Durable Object through `connect`, as a stream of the parts over RPC;
React Router with [`personalDataExportResponse`](/guides/react-router/#exporting-a-persons-data),
a response a loader returns; and the command line with
[`bounda personal-data export`](/reference/cli/#bounda-personal-data-export-and-bounda-forget-person).

Each store keeps the person an event names in a `person` column, indexed with the position, and
the adapters read by it with `readByPerson`; a scheduled command is found by the `persons` it
carries, and a dead letter by its `person`, its `statePerson`, its `readPersons` or its `persons`,
every one read a page at a time with `listByPerson`. A redaction marks every value it seals for good as such in its
envelope, so each event of a page says itself which of its fields were redacted, and the
redactions are read from the person's own stream a window of versions at a time. `forget` and the
export find those
rows, and the snapshots and remembered answers `forget` removes or erases, through an index, never by
reading every row: PostgreSQL indexes the `persons` column itself, and SQLite, the Durable Object
included, keeps a table of which row names which person, written and removed by the same statement
as the row.
