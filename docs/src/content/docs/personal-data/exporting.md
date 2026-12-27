---
title: Exporting a person's data
description: Answer a person's right of access and of portability. Everything the store holds about them, why it is kept and who received it, in one call.
---

A person may ask for a copy of everything you hold about them. One call answers it:

```ts
const exported = await app.exportPersonalData("c-42");
```

It answers what the store holds that names the person, for them to take away, as the right of access
and the right to portability ask. `exportPersonalData` is on the client every host gives, as `forget`
is.

It holds the whole export in memory. For a person with a long history, or a file they download, [stream
it](#a-long-history).

## What they receive

| Part | What it says |
|---|---|
| `events`, `scheduledCommands`, `deadLetters`, `subscriberFailures`, `answers`, `readModels` | Each record that names them, with their personal fields opened |
| `categories`, `automatedDecisions` | Why each kind of data is kept, where it came from and until when, and what is decided with it |
| `laws` | Their rights, and the articles behind the document |
| `recipients`, `stores` | Who received their data, and which stores keep it out of the jurisdiction of `storage` |
| `restrictions`, `redactions` | What they asked to restrict, and what was corrected |

[What an export holds](/personal-data/what-an-export-holds/) shows a whole one and explains each field.

### What it leaves out

Only what is marked comes out, and that is the limit to know:

- **A field left unmarked** is not personal data to Bounda. The rest of an `OrderPlaced` is the
  order's, and stays out.
- **A read model without a person field** is a view Bounda cannot tell is about anyone.
- **What a port sent out** is at the mailing provider or the search index, which `recipients` names.
- **An event stored before its type marked its fields** is found once the
  [backfill](/personal-data/marking-later/) has sealed it.
- **What they did as an actor**, as an employee who edits customers' records: the export finds the events
  about them, not those whose [`actor`](/concepts/ids-causation-and-correlation/#who-acts) they are.
- **The access log's records** that name them, which are [in your
  sink](/personal-data/access-log/#records-that-name-a-person), not in the store.
- **Text that may quote someone else** is [held back](#someone-elses-data).

An app that owes a person more than their marked fields takes this export and adds what it knows from
its ports.

For someone who acts in the app, add what they did:

- [`app.events.read`](/guides/reading-the-stream/) hands out every event with its `metadata.actor`. Keep
  those that are theirs, and of each only its type and its time. The rest is about the people they worked
  on: their ids are in the clear, and so is every field left unmarked.
- The access log says what they opened, by its `actor`.

## The laws it is asked under

An export says what a [law the app is under](/personal-data/categories/#the-laws-the-app-is-under)
makes of the person's data: their rights, each category's basis, the transfer a recipient or a store
is. An app under one law asks nothing more, and the export is under that law.

An app under two laws or more names those the person asks under, since a law need not reach every
person:

```ts
const exported = await app.exportPersonalData("c-42", { laws: ["gdpr"] });
```

- `laws` names one or more of the app's laws, each once. `streamPersonalData` takes it too. A tenant
  [under fewer laws](/personal-data/laws-per-tenant/) is refused any other of the app's, with a
  `ValidationError` that names those it is under.
- An export under every law of the tenant takes [`await
  app.getLaws()`](/personal-data/laws-per-tenant/#asking-which-laws-a-tenant-is-under). Another list
  read while the app runs, as `privacyLawsOf` and `loadPrivacyLaws` answer it, does not compile
  there: the compiler does not know which laws it names.
- Without it the call does not compile, and the app [refuses](#when-it-is-refused) it.
- The document says nothing under a law not asked: every `laws` in it holds the laws asked, in the
  order `bounda.personal-data.ts` declares them, and `stores` lists a store only where one of them
  counts its place a transfer. A recipient disclosed to before the app declared a law [says nothing
  under it](/personal-data/recipients-over-time/#what-a-disclosure-keeps).
- `ccpa` is asked alone, in a call of its own: [it holds back](/reference/ccpa/#what-an-export-never-shows)
  what the other laws give. An app under it has no list with every law.
- Under one law, naming it is the same as leaving it out.

One export under two laws holds what both say, side by side. An answer under each alone is two calls.

## A long history

`streamPersonalData` hands out the same export a part at a time, as it reads it. At most a page of
records is held at once, whatever the person's history: years of events, many streams, large read
models. It works alike on a request handler and on a Durable Object, and is on the client every host
gives.

```ts
for await (const part of await app.streamPersonalData("c-42")) {
  if (part.kind === "header") console.log(part.header.position);
  if (part.kind === "event") console.log(part.event.type);
}
```

1. The first part is the `header`: everything of the export but its records, and `readModels`, the
   read models whose rows follow.
2. Then come the records, a part each, in the order of the export: `redaction`, `event`,
   `scheduledCommand`, `deadLetter`, `subscriberFailure`, `answer`, and `row` with its `readModel`, the
   read models in the header's order.

A page is read only when the reader asks for the parts that follow, so a slow reader holds nothing more.

### As a JSON document

`personalDataExportJson(parts)` writes the parts as the document `exportPersonalData` answers, the text
`JSON.stringify(exported, null, 2)` writes of it. It is a `ReadableStream` of bytes, a body for a
response or a file:

```ts
import { personalDataExportJson } from "@bounda-dev/core";

const body = personalDataExportJson(await app.as("dpo").streamPersonalData("c-42"));
await pipeline(Readable.fromWeb(body), createWriteStream("c-42.json", { mode: 0o600 }));
```

- It reads a part only when the stream is read. Cancelling the stream closes the parts.
- When a part rejects, the stream errors where the document was cut. Whoever reads it finds it is not
  valid JSON, never a shorter export that looks whole.

## Handing it to the person

Answer their request with that body, as a file to save that no cache keeps a copy of:

```ts
const client = app.as("dpo");
const response = new Response(personalDataExportJson(await client.streamPersonalData("c-42")), {
  headers: {
    "content-type": "application/json; charset=utf-8",
    "content-disposition": 'attachment; filename="personal-data.json"',
    "cache-control": "no-store",
  },
});
```

- **Behind [any server](/guides/serving-requests/)**, use the body as above.
- **On [Cloudflare](/adapters/cloudflare/)**, the client `connect` gives streams the parts from the
  Durable Object over RPC.
- **From the command line**, [`bounda personal-data
  export`](/reference/cli/person/#bounda-personal-data-export) streams it to you.
- **With `@bounda-dev/react-router`**, [`personalDataExportResponse`](/guides/react-router/#exporting-a-persons-data)
  makes this response.

## When it is refused

| What happened | `exportPersonalData` | `streamPersonalData` |
|---|---|---|
| The id is empty: `ValidationError` | Rejects | Rejects before it hands anything out |
| [`laws`](#the-laws-it-is-asked-under) is missing under two laws or more, or is not a list of the tenant's laws, each once: `ValidationError` | Rejects | Rejects before it hands anything out |
| The [tenant was forgotten](/personal-data/forgetting-a-tenant/): `TenantForgottenError` | Rejects | Rejects before it hands anything out |
| The person was forgotten, restricted, lifted or redacted while it read: `ConcurrencyError`, code `CONCURRENCY_CONFLICT` | Reads them again, up to `runtime.commands.concurrencyRetries` more times, as a command does. Then it rejects | The reading rejects at once |

An export started again reads the person as they are then. The promise of `streamPersonalData` resolves
once the header is read, which is why a refusal comes before anything is handed out.

## In the access log

The [access log](/personal-data/access-log/) records an export twice, both records with the same
`exportId`:

1. `started`, before anything is handed out.
2. How it ended, with how many records of each kind it handed out by then: `ok` at the end, `failed`
   when a part rejected, or `cancelled` when the reader stopped first. `for await` stops on `break`, and a
   response body when the client goes away.

- An export refused before it reads leaves one record, `refused`, and one that fails before its header
  one, `failed`.
- Each time `exportPersonalData` reads the person again, that reading is recorded too.
- A `started` alone says the export may have handed out anything up to the whole. Its reader neither read
  to the end nor stopped it, as a `for await` left hanging or an iterator dropped, or its process died on
  the way.

## Someone else's data

Article 15(4) asks that the copy not adversely affect the rights and freedoms of others.

- **A field marked `personal`** is the data of the person its event, state, command or row names. The app
  declared it so, and the export hands it to them. A field that holds someone else's data, a note that
  names a friend, is the app's to model, with an event of that other person's own.
- **Text the app's code wrote** may quote whatever the work read: an error a handler threw, or a
  rejection a command remembered. Bounda knows whose data that was, and encrypts the text under the keys
  of all of them.

Text encrypted under the person alone comes out as theirs. Text encrypted under someone else too may
quote them, so the export holds it back: it reads `null`, and its record says in `withheld` which fields
and why.

```ts
withheld: [
  { field: "errorMessage", reason: "rights-of-others" },
  { field: "errorStack", reason: "rights-of-others" },
]
```

- A dead letter or a subscriber failure holds back its `errorMessage` and `errorStack`, and an answer its
  `idempotencyKey` and `outcome`.
- The article that asks for each reason is in the export's `laws.gdpr.withheld`, once for the whole
  document.
- Text that no longer opens, because someone it is encrypted under was forgotten, reads `null` with
  nothing held back: there is nothing left to hand over.
- Under [the CCPA](/reference/ccpa/#what-an-export-never-shows) the reason can also be
  `never-disclosed`: a value the person may not be shown even though it is theirs, such as the number of
  their passport, or a text that may quote one.

### Weighing what was held back

Whether handing a value over would adversely affect the other person is the controller's to weigh, and it
must never end in refusing the person everything. To weigh it, `includeWithheld` opens those values, still
named in `withheld`:

```ts
const review = await app.as("dpo").exportPersonalData("c-42", { includeWithheld: true });
```

Never hand such an export to the person as it is. Hand them the one without it, and what the controller
decided to release.

- `streamPersonalData` takes the same option, and so does [`bounda personal-data export
  --include-withheld`](/reference/cli/person/#bounda-personal-data-export).
- The [access log](/personal-data/access-log/) records `includeWithheld`, and names, after the person,
  everyone else whose data the values it opened may quote.
- A value opened of someone whose processing is [restricted](/personal-data/restricting/) is named in its
  record's `restricted` too.

### Whose data a text may quote

The error text of a [dead letter](/guides/dead-letters/), and of a subscriber's last failure, is encrypted
under the keys of everyone whose data the work read:

- the person its event names, and the one its process state names;
- those whose aggregates the commands it dispatched loaded;
- those whose rows a projection read through its `table`, sealed or in the clear;
- those a [port's answer](/guides/calling-the-outside-world/#personal-data-a-port-returns) or a raw read
  named.

The letter names them in `person`, `statePerson` and `readPersons`, and the failure in `person` and
`readPersons`.

A rejection remembered under an idempotency key is encrypted under everyone whose data the state it was
decided on held, those its ports' answers named, and the person the command touches.

Each of them finds the record in their export, and in a [restriction](/personal-data/restricting/) or a
[redaction](/personal-data/correcting/) of theirs. The text opens only while every one of them holds their
keys, so forgetting any of them makes it unreadable.

### What Bounda cannot read

Bounda cannot read what a port answers, or what a projection or a query reads through `client.raw`. The
code that has it says whose it is:

- **A port** says it in its module's `returnsPersonalData`, required of every port whose calls answer what
  can hold text. See [personal data a port
  returns](/guides/calling-the-outside-world/#personal-data-a-port-returns).
- **A projection or a query** says it after a raw read, with `client.rawReadOf`:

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

`rawReadOf` takes the person ids, and `{ categories }`: those of the fields the read model marks
`.personal()` when left out. A read model that marks none has to name them, or it throws
`ConfigurationError`, as it does for a category the app does not have.

| Called in | What it does |
|---|---|
| A projection | What the projection then throws is encrypted under those persons too, under the key a value of theirs of each category is written under. One forgotten in it reads as forgotten |
| A query | The access log names them. A restricted person throws `ProcessingRestrictedError`, unless the query asks with `includeRestricted` |

A raw statement over the query's own read model with `client.unrestricted()` in its `WHERE` reads none of
the restricted persons' rows to begin with.

What the code does not declare, Bounda cannot see. Text built from it comes out as the person's, and is the
controller's to read before handing an export over.
