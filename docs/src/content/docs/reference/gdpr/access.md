---
title: Information and access (articles 12 to 15)
description: "How you answer a person who asks about their data: the call for each request, the privacy notice and the export."
---

Articles 12 to 15 say how you answer a person, what you tell them without being asked, and what you
hand over when they ask for their data.

## Transparency and modalities (article 12)

You answer a person in plain language, without undue delay and within a month of their request, and you
confirm who is asking.

**What Bounda does**

- Each request about stored data is one call, and one command of the [CLI](/reference/cli/). The
  call is on every [`BoundaClient`](/personal-data/): the app itself, and the client [every
  host](/guides/serving-requests/) gives, such as a Durable Object's through `connect`.

| The person asks for | Call | Command |
| --- | --- | --- |
| Access, or a portable copy | `exportPersonalData`, `streamPersonalData` | [`bounda personal-data export`](/reference/cli/person/#bounda-personal-data-export) |
| Rectification | `redact` | [`bounda redact`](/reference/cli/person/#bounda-redact) |
| Erasure, or withdrawing a consent | `forget` | [`bounda forget`](/reference/cli/person/#bounda-forget) |
| Restriction | `restrict`, `unrestrict` | [`bounda restrict`](/reference/cli/person/#bounda-restrict), [`bounda unrestrict`](/reference/cli/person/#bounda-unrestrict) |
| Who received their data | `recipientsOf` | [`bounda recipients <person>`](/reference/cli/declaration/#bounda-recipients) |

**What stays yours**

- **Who is asking, 12(6).** Every call takes a person's id, and the app authenticates the person
  before it passes one. `createWorker` on Cloudflare has no authentication of its own.
- **The time limit, 12(3).** It is one month, extendable by two. Bounda keeps no record of requests
  or deadlines.
- **A refusal, 12(4).** You tell the person of it, and why.
- **A manifestly unfounded or excessive request, 12(5).** You charge for it, or refuse it.
- **The form of the answer, 12(1).** The export is a JSON document. A page that shows it in plain
  language is the app's.

## The information to give (articles 13 and 14)

You tell the person what you do with their data in a privacy notice.

**What Bounda does**

- `bounda personal-data inventory --json` prints most of what the notice has to say, to write it
  from or to check it against:
  - the purposes and the basis of each category, and the kinds of data it holds, with the condition of its special data or the
    authority of its criminal data;
  - its retention, and its sources, 14(2)(f);
  - the recipients, with their country and the safeguard, article and legal regime of a transfer;
  - the automated decisions, with their logic.

**What stays yours**

- The notice itself.
- What the code does not know: the identity and contact details of the controller and of its data
  protection officer, the legitimate interests pursued, and whether giving the data is a requirement
  of a contract or of the law.
- The person's rights, how to withdraw a consent and the complaint to an authority, which the inventory
  does not print.

## Access (article 15)

The person gets a copy of their data, and is told what you do with it.

**What Bounda does**

- [`exportPersonalData`](/personal-data/exporting/) answers every item of 15(1) and 15(2) from what
  the app declares, with nothing written by hand beside it.
- It holds every event and read-model row that names the person, the scheduled commands and dead
  letters that hold their data, the text of errors sealed under them, and the answers remembered for
  their commands.
- A value sealed for them comes out under the category it was sealed in, even when its type or
  command no longer marks it.
- Restricted data comes out too, marked: the right of access holds while a restriction does.
- What may quote someone else is [held back](#the-rights-of-others-154), and listed.
- The [access log](/personal-data/access-log/) records each export before it hands anything out, and
  again as it ends. One cut short, or whose process died, is on record too.

**What stays yours**

- Weighing [the rights of others](#the-rights-of-others-154), and reading what Bounda cannot see of
  theirs before you hand an export over.
- Adding [what the export cannot hold](#what-the-export-cannot-hold).
- Charging for further copies, 15(3).

### Each item of 15(1) and 15(2)

| Article 15 | In the export |
| --- | --- |
| Confirmation that data is processed, and the data | Every record that names the person, with the category of each field, and `held` per category |
| (a) The purposes | Each category's `purposes`, with its `laws.gdpr.basis` and, for special or criminal data, its `special` condition or `criminal` authority |
| (b) The categories of data | `categories`, with the kinds of data each `holds` and the special categories among them, and whether the app retired it |
| (c) The recipients, and 15(2) the safeguards of a transfer | `recipients`, as `recipientsOf` lists them: a recipient once under each transfer the data went through, each `laws.gdpr.transfer` with its safeguard, article and legal regime. And `stores`, those kept out of `storage`'s jurisdiction, each with the transfer it is |
| (d) How long it is kept | Each category's `retention`, `keptUntil` and `restrictedUntil` |
| (e) Rectification, erasure, restriction and objection | `laws.gdpr.rights` |
| (f) The complaint to a supervisory authority | `laws.gdpr.rights`, `complaint` |
| (g) The source of data not collected from the person | Each category's `sources` |
| (h) Automated decisions, profiling included | `automatedDecisions`, with their `measures` on special categories of data |

### The copy, 15(3)

The export is a JSON document. Pick the way out that fits:

- **A long history.** [`streamPersonalData`](/personal-data/exporting/#a-long-history) hands it out
  a part at a time, with a page of records at most in memory, however much of it was redacted.
  `personalDataExportJson` writes the parts as the same document, as a stream of bytes: the body of
  a response or of a file.
- **With `@bounda-dev/react-router` or `@bounda-dev/nextjs`**, a route answers
  `personalDataExportResponse`, in [React Router](/guides/react-router/#exporting-a-persons-data) and in
  [Next.js](/guides/nextjs/#exporting-a-persons-data), which no cache keeps.
- **The CLI.** [`bounda personal-data export`](/reference/cli/person/#bounda-personal-data-export)
  with `--output <file>` writes a file readable by its owner alone.

### The rights of others, 15(4)

The export hands each person what is theirs alone.

- **A field marked `personal`** is the data of the person its event, state, command or row names, as
  the app declares it.
- **Text your code wrote**, the error in a [dead letter](/guides/dead-letters/#what-a-letter-holds)
  or a remembered rejection, may quote whatever the work read. So Bounda seals it under everyone
  whose data the work read: see [who that is](/personal-data/exporting/#someone-elses-data).
- **Text sealed under someone else too** reads `null`. Its record names it in `withheld`, with
  `reason: "rights-of-others"`, and the export's `laws.gdpr.withheld` gives the article. You see
  what was held back, and why.

Weighing one person's rights against the other's is yours, and recital 63 asks that it never end in
refusing the person everything. `includeWithheld` opens the held-back values, still marked, for you
to read before you decide what to release. The access log then names the other persons whose data
they may quote.

Bounda cannot tell whose data a port returned, or a projection read through `client.raw`. The code
names the persons:

- a port in
  [`returnsPersonalData`](/guides/calling-the-outside-world/#personal-data-a-port-returns), which
  every port whose calls answer text must export;
- a raw read with `client.rawReadOf`.

Bounda cannot see two things, so read them yourself before you hand an export over:

- a field marked for one person that holds another's data, such as a note that names a friend;
- what came from a raw read the code does not declare.

### What the export cannot hold

It leaves out what Bounda does not know of: a field left unmarked, a read model without a field
marked `.person()`, and whatever a port sent out. An app that owes the person more adds it from its
ports.

It also leaves out what they did as an [actor](/concepts/ids-causation-and-correlation/#who-acts), as an
employee does, and the access log's records that name them. [What it leaves
out](/personal-data/exporting/#what-it-leaves-out) says where to find both. And two persons who [share an
id](/personal-data/marking/#whose-id-it-is) come out as one, so no two may.
