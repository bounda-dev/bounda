---
title: What an export holds
description: Each part and field of a person's export, what the GDPR asks of it, and how a long history is read.
---

Each part and field of the document that [exporting a person's data](/personal-data/exporting/) answers.
Read it when you explain an export to the person it is about, or write a program that reads one.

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
    { commandId, type: "RemindCustomer", executeAt, scheduledAt, data: { email },
      categories: { email: "default" }, restricted: [] },
  ],
  deadLetters: [
    { id, kind: "policy", handler: "customer.welcomeOnCustomerRegistered",
      errorMessage: "no mailbox for ana@example.com", errorStack, data: {}, categories: {},
      restricted: ["errorMessage", "errorStack"], withheld: [] },
  ],
  subscriberFailures: [
    { subscriber: "projection:customerDirectory", eventId, eventType: "CustomerRegistered",
      errorMessage: "cannot index ana@example.com", errorStack,
      restricted: ["errorMessage", "errorStack"], withheld: [] },
  ],
  answers: [
    { idempotencyKey: "confirm-7", expiresAt,
      outcome: { rejected: "NotYet", message: "ana@example.com cannot be confirmed yet",
        aggregateType: "customer", aggregateId: "c-42" },
      restricted: ["outcome"], withheld: [] },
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

## The document

| Field | What it is |
|---|---|
| `version` | The version of the export's format |
| `personId` | The person it is about |
| `exportedAt` | When it was taken, on the app's clock |
| `position` | The head of the stream when the export began. `events` holds those up to it |
| `laws` | What each [law the app is under](/personal-data/categories/#the-laws-the-app-is-under) says of the export as a whole: the person's [rights](#their-rights), and the article behind each value [held back](/personal-data/exporting/#someone-elses-data) |

What a law says of a category, a decision, a recipient or a store is in that one's own `laws`. Each
`laws` holds the laws the export was [asked under](/personal-data/exporting/#the-laws-it-is-asked-under),
the app's own when it is under one.

### Versions of the format

`version` comes first, so a program that reads exports learns which format it holds before anything else.
It is `PERSONAL_DATA_EXPORT_VERSION` from `@bounda-dev/core`. A release that changes what a section holds,
or adds one, numbers a new version.

| Version | What changed |
|---|---|
| None | Written before Bounda numbered the format |
| 1 | A recipient's transfer is derived as the export is written |
| 2 | Each recipient disclosed data has the transfer [kept with the disclosure](/personal-data/recipients-over-time/#what-a-disclosure-keeps), and is listed once under each transfer |
| 3 | Each category says whether it is [`retired`](/personal-data/changing-the-declaration/#retiring-a-category) |
| 4 | Each category says what it [`holds`](/personal-data/categories/#what-a-category-holds). Each recipient names the `implementation` of the port it receives the data through. What each law says is kept apart, in `laws` |

## What article 15(1) asks

The export says everything article 15(1) of the GDPR asks besides the data, from what the app declares, so
nothing has to be written by hand next to it:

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

## The records

Each part is a list of records that name the person, but `readModels`, which has a list for each read model.

| Part | Which records | In the order of |
|---|---|---|
| `events` | Every event up to `position` that names them, by its field marked `person` or its aggregate's id. Those of their own stream, `bounda:<personId>`, are included | Their position |
| `scheduledCommands` | The commands waiting to run whose payload holds personal fields of theirs | The scheduler's keys |
| `deadLetters` | The handler runs that gave up on work about them or that read their data, and the scheduled commands that gave up and hold their fields | Their ids |
| `subscriberFailures` | The last failures of the subscribers on an event that names them, or whose delivery read their data | |
| `answers` | What the commands dispatched with an idempotency key that concern them answered, as long as each is [remembered](/personal-data/forgetting/#remembered-answers) and opens | As the store files them |
| `readModels` | For every read model with a field marked [`.person()`](/personal-data/read-models/), the rows whose person field holds the id, or none | Their primary key |

After `forget`, the person's events and letters are still theirs. Every field and error text reads as
`null`, as a handler reads it. The fields an [exemption](/personal-data/categories/#purposes-and-exemptions)
kept still come out, named in `restricted`.

### What every record says

| Field | In | What it is |
|---|---|---|
| `data` | Events, scheduled commands, dead letters, rows | The personal fields of the person, opened, and [nothing else](#which-fields-data-holds) of the payload or the row |
| `categories` | The same | The category of each field of `data` |
| `restricted` | All | [What of the record a restriction covers](#restrictions) |
| `redacted` | Events | The fields of `data` a [redaction](#redactions) sealed. They read `null` |
| `withheld` | Dead letters, subscriber failures, answers | What the export [holds back](/personal-data/exporting/#someone-elses-data), since it may quote someone else. Under [the CCPA](/reference/ccpa/#what-an-export-never-shows), events and rows have it too |

### What each kind adds

| Record | Field | What it is |
|---|---|---|
| Event | `id`, `type`, `aggregateType`, `aggregateId`, `version`, `position`, `timestamp` | Which event it is, and when |
| Scheduled command | `commandId` | The id the dispatch answered or, for one the runtime scheduled itself, the scheduler's key |
| | `type` | The command's current name |
| | `executeAt`, `scheduledAt` | When it runs, and when it was scheduled. The second is absent for one stored before Bounda recorded it |
| Dead letter | `id`, `kind`, `handler` | The letter, its kind, and the name of what gave up |
| | `errorMessage`, `errorStack` | The error's text, which is encrypted with the person's keys, opened. Absent from a letter whose text is not encrypted under them |
| Subscriber failure | `subscriber`, `eventId`, `eventType` | Who failed, on which event |
| | `errorMessage`, `errorStack` | As a dead letter's. See [error text](/reference/observability/#error-text) |
| Answer | `idempotencyKey`, `expiresAt` | The key, and until when the answer is remembered |
| | `outcome` | What the command answered |
| Row | `key` | Its primary key, so the person can tell the rows apart |

### Which fields `data` holds

| Record | Its fields |
|---|---|
| Event | The fields its type marks `personal` now, and every other field the store holds sealed for the person |
| A process's lifecycle event | The same, of the process's state. It names the person [the state names](/personal-data/marking/#in-a-processs-state) |
| Scheduled command, or a dead letter of one | The fields its command marks now, in its [current shape](/personal-data/marking/#in-a-commands-payload), and every other field it holds sealed for the person, of a command the app no longer has too |
| Any other dead letter | None |
| Row | Its fields marked `.personal()` |

- An event without such fields has an empty `data`.
- So data the code no longer knows still comes out: an event of a [retired
  type](/guides/retiring-events/#retiring-an-event-type) or aggregate, the state of a retired process, or a
  field its type no longer marks.
- A field held sealed comes under the category its envelope names. One in the clear comes under the one its
  marks give.
- What the marks the store recorded for such an event mark is listed as a field its type marks.

## Categories

`categories` describes every category of the app, by name:

| Field | What it is | `null`, or empty |
|---|---|---|
| `holds` | The [kinds of data](/personal-data/categories/#what-a-category-holds) it contains | `null` for the default category, which does not say |
| `purposes` | What it is collected for | Empty for the default category |
| `processedFor` | Those among the purposes the GDPR has [rules for](/personal-data/categories/#purposes-and-exemptions) | Empty for the default category |
| `sources` | Where the data came from | Empty for the default category |
| `retired` | Whether the app [retired](/personal-data/changing-the-declaration/#retiring-a-category) it, collecting nothing in it any more | |
| `retention` | How long it is kept after the person's last activity | `null` when nothing forgets it for inactivity |
| `held` | Whether the runtime held data of theirs in it when the export began: a key of theirs, in force or kept | |
| `keptUntil` | When the retention forgets what they hold of it, unless they are active again before | `null` when nothing forgets it, or they hold none |
| `restrictedUntil` | When what an exemption kept of it past a forgetting goes | `null` when it kept nothing |

`keptUntil` is the earlier of the category's own retention and the default one's, which forgets the person as
a whole. For a category an exemption keeps past that, it is the category's own.

A [restriction](/personal-data/restricting/) makes a retention wait until it is lifted: one that
covers the category, the category's own; any of the person's, the default one's. So either date is
when the data goes at the soonest.

In `laws.gdpr`, each category has:

| Field | What it is | `null`, or empty |
|---|---|---|
| `basis` | The basis it is processed on | `null` for the default category, which declares none |
| `special` | Its [special categories](/personal-data/categories/#special-categories-and-criminal-data) of data: the `kinds` it holds that article 9(1) lists, with their condition of article 9(2) | `null` when it holds none |
| `criminal` | The authority it processes criminal data under | `null` when it holds none |
| `erasureExemptions` | The exemptions that keep it past its erasure, each with its point of article 17(3) | Empty when erasure reaches it |

## Automated decisions

`automatedDecisions` are the decisions [`bounda.personal-data.ts` declares](/personal-data/categories/) on a
category the app holds data of theirs in. Each says its `name`, its `categories`, the `logic` involved, its
`significance` and `consequences` for the person and whether it is `profiling`, with its `measures` when it
declares them and its `ground` in `laws.gdpr`.

## Their rights

`laws.gdpr.rights` lists the person's rights, from the basis each category declares. Each has its `article`
and the `categories` it reaches, `null` for all of their data:

| `right` | Article | The categories it reaches | Listed |
|---|---|---|---|
| `access` | 15 | All | Always |
| `rectification` | 16 | All | Always |
| `erasure` | 17 | Every one but those an [exemption](/personal-data/categories/#purposes-and-exemptions) of article 17(3) keeps | Always |
| `restriction` | 18 | All | Always |
| `portability` | 20 | Those on `consent` or `contract`, or whose special data rests on `explicit-consent` (20(1)(a)) | When it reaches one |
| `objection` | 21(1) | Those on `public-task` or `legitimate-interests` | Always, empty when none is |
| `objection-to-direct-marketing` | 21(2) | Those processed for it | When it reaches one |
| `objection-to-research-or-statistics` | 21(6) | Those processed for `scientific-or-historical-research` or `statistics`, on any basis but `public-task` | When it reaches one |
| `withdraw-consent` | 7(3) | Those on `consent`, or whose special data rests on `explicit-consent` | When it reaches one |
| `human-intervention` | 22(3) | Those of an automated decision on a `contract` or `explicit-consent` | When it reaches one |
| `complaint` | 77 | All | Always |

Under the UK GDPR, `laws["uk-gdpr"].rights` differs in [the complaints, the objection and human
intervention](/reference/uk-gdpr/#what-it-tells). [The FADP](/reference/fadp/#what-it-tells), [the
LGPD](/reference/lgpd/#what-it-tells) and [the CCPA](/reference/ccpa/#what-it-tells) give rights of their
own, in the `rights` of each.

## Restrictions

`restrictions` are the [restrictions](/personal-data/restricting/) the person asked for and has not had
lifted, one per `ground`. Each has the `categories` it covers, `null` for the person as a whole, and `since`
when. A lift announced is among `events`, as `ProcessingRestrictionLiftAnnounced` with `liftsAt`.

Restricted data is still in the export, since the right of access holds. Every record says in `restricted`
what of it a restriction covers:

| When | What `restricted` names |
|---|---|
| A category is restricted, or kept under an erasure exemption | Its fields of `data` |
| The person is restricted as a whole | Every field of `data` |
| Any restriction holds | `errorMessage` and `errorStack`, or an answer's `outcome`, since an error's text or a rejection's message may quote any of their data |

## Redactions

`redactions` are the [redactions](/personal-data/correcting/) of their data, in the order they were made. Each
has the `eventId` of its `PersonalDataRedacted`, `at` when, and the `events` and `fields` it sealed, never a
value. They are named as the code that exports reads them ([across
releases](/personal-data/how-a-correction-works/#redactions-across-releases)).

## Recipients

`recipients` are the [recipients](/personal-data/recipients/) of their data, as `recipientsOf` lists them: each
one disclosed data of theirs, presumed to hold it, or declared for a category of theirs.

| Field | What it is |
|---|---|
| `port`, `implementation`, `name` | The port, its implementation and the recipient that one declares |
| `country` | Its country |
| `status` | `disclosed`, `presumed` or `declared` |
| `categories` | The categories concerned, each with its `basis` in `laws.gdpr` |
| `firstDisclosedAt`, `lastDisclosedAt` | When data of theirs was disclosed to it. `null` unless it was |
| `declared` | `false` when the app no longer has that port or implementation |
| `laws.gdpr.kind` | What it is to the controller, such as a `processor` |
| `laws.gdpr.transfer` | [The transfer](#transfers) sending it data is, as article 15(1)(c) asks. `null` inside the European Economic Area |

## Stores

`stores` are the stores the app keeps out of the jurisdiction `storage` declares and of the European Economic
Area, as article 15(2) asks. It is empty while every store is kept where `storage` is. See [stores in another
jurisdiction](/personal-data/transfers/#in-another-jurisdiction).

| Field | What it is |
|---|---|
| `store` | `read-model`, one that holds personal data; `master-key`; `tenant-keys`, the tenant's key; or `forget-ledger` |
| `readModel` | The read model's name, `null` for any other store |
| `location` | Where it is kept |
| `laws.gdpr.transfer` | [The transfer](#transfers) keeping it there is |

### Transfers

A recipient's transfer and a store's hold the same:

| Field | What it is |
|---|---|
| `safeguard` | What allows it, or `adequacy` for a country an adequacy decision covers whole |
| `article` | The article it rests on |
| `regime` | The legal regime the data goes to, or the store is under, as [`regimeOf`](/personal-data/transfers/) names its location: a store in `"fedramp"` is under `"US"` |
| `partialAdequacy` | The [partial adequacy decision](/personal-data/transfers/#partial-adequacy-decisions) the safeguard names, or `null` |

## How a long history is read

What the export says of the person holds for all of it: their restrictions, their redactions and what a
forgetting left.

- The events stop at `position`.
- Every other store is read as it stands when its turn comes, a page at a time by a key no write changes, so
  nothing is skipped or handed out twice. Subscriber failures alone are read whole, as one page.
- A read model's rows are read through its own storage, which may be another adapter's, in pages by primary
  key. A projection that writes a row meanwhile cannot make another skip or repeat.

### What stops it

When the export has read everything, it reads the person's own stream, `bounda:<personId>`, again. If they
were forgotten, restricted, lifted or redacted since it began, the marks it read could be wrong. It then
[reads them again or rejects](/personal-data/exporting/#when-it-is-refused).

### What it costs

`forget` and the export find the person's rows through an index, and never by reading every row. The same holds
for the snapshots and remembered answers `forget` removes or erases.

- Each store keeps the person an event names in a `person` column, indexed with the position, and the adapters
  read by it with `readByPerson`.
- A scheduled command is found by the `persons` it carries, and a dead letter by its `person`, `statePerson`,
  `readPersons` or `persons`, read a page at a time with `listByPerson`.
- PostgreSQL indexes the `persons` column itself. SQLite, the Durable Object included, keeps a table of which
  row names which person, written and removed by the same statement as the row.
- A redaction marks every value it seals as such in its envelope, so each event of a page says itself which of
  its fields were redacted. The redactions are read from the person's own stream, a window of versions at a
  time.
