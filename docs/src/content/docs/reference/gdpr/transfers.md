---
title: Transfers and remedies (articles 44 to 49 and 77 to 82)
description: What Bounda asks and keeps of each transfer out of the European Economic Area, and what stays yours, complaints and liability included.
---

Articles 44 to 49 say when personal data may leave the European Economic Area. Articles 77 to 82 say
what a person may do when the law is not kept. To declare where your data is, read [where data is
kept](/personal-data/transfers/) and
[recipients](/personal-data/recipients/#a-transfer-by-its-country).

## Transfers out of the EEA (articles 44 to 49)

Data leaves the area only where an adequacy decision, a safeguard or a derogation allows it.

**What Bounda does**

- **Recipients.** Each one declares its `country`. The app does not start on a transfer without
  [what allows it](#what-allows-a-transfer).
- **Stores.** Every database and store can declare its
  [`location`](/personal-data/transfers/#declaring-it), and so can the master key. Once `storage`
  declares one, the app does not start on a store [kept in another country](#a-store-in-another-country)
  than `storage` without what allows it.
- **The person is told, 15(2).** The export and `recipientsOf` say where their data went, by the
  legal regime it went to, and on what it rests, with the article and any partial decision.
- **Your record lists every transfer, 30(1)(e),** the same way. On a partial decision it names what
  you verify of the recipient.
- **A tenant's export, 28(3)(g),** sums the recipients of every person in it, once under each
  identity and transfer a disclosure was recorded with. It counts under the same ones those of
  persons forgotten before.
- **What allowed a transfer is kept** [as it was that day](#why-a-disclosure-keeps-its-transfer).

**What stays yours**

- **Where `storage` is.** Its location is the app's. Outside the European Economic Area, Bounda asks
  for no safeguard and records no transfer for it. While it declares none, no store is judged, and only
  `bounda personal-data inventory` reports it.
- The safeguard itself: the clauses signed and the transfer impact assessment.
- The truth of every `location` but the one Cloudflare holds an object to. Bounda cannot see where a
  PostgreSQL server, a SQLite file or a process runs. The processes of a Node app must run where its
  storage is.
- Where you put the backups, the logs and the access log `bounda.audit.ts` receives.
- On Cloudflare, where the Worker's secrets are kept, and so the master key. The jurisdiction holds
  the objects, not the Worker that serves each request near it.
- Being in scope of a [partial adequacy
  decision](/personal-data/transfers/#partial-adequacy-decisions). The safeguard that names it says
  you are, and Bounda cannot verify it. The record of processing names the condition beside each
  such transfer, for you to review. A Data Privacy Framework certification lapses unless it is
  renewed every year.
- What [a decision for a whole country leaves
  out](/personal-data/transfers/#what-a-decision-for-a-whole-country-leaves-out), in the Faroe
  Islands, Brazil and Israel.

### What allows a transfer

A recipient's `country` is an ISO 3166-1 alpha-2 code, and says what its transfer needs:

| Where | Article | `safeguard` |
| --- | --- | --- |
| The European Economic Area, the Åland Islands and the outermost regions of France included, which have ISO codes of their own | | None. With one, the app does not start |
| A country an adequacy decision of the European Commission covers whole (`ADEQUATE_COUNTRIES`) | 45 | None. With one, the app does not start |
| Canada, Japan, the Republic of Korea or the United States, for a recipient in the scope of its decision (`PARTIAL_ADEQUACY`) | 45 | `pipeda`, `appi`, `pipa` or `data-privacy-framework`, in that order |
| Anywhere else, or out of that scope | 46 to 49 | `standard-contractual-clauses`, 46(2)(c); `binding-corporate-rules`, 47; `code-of-conduct`, 46(2)(e); `certification`, 46(2)(f); or `derogation`, 49 |

The four decisions of the third row cover "one or more specified sectors" alone, as article 45(1)
allows, so they hold only for the recipients in scope. The types, the app and the record of
processing refuse a transfer there without a safeguard: see [whom each covers and leaves
out](/personal-data/transfers/#partial-adequacy-decisions).

### A store in another country

The location `storage` declares is the app's. Once it declares one, a read model, tenant key store,
forget ledger or key wrapper that declares none, or another without the safeguard it takes, stops
the app from starting and the record of processing from being drawn.

- **Why the keys count too.** Each store carries the persons' data, or the key that opens it.
  Encryption protects data from a transfer only while its keys stay where the data is (EDPB
  recommendations 01/2020).
- **Which safeguards.** Those a recipient there takes, but `derogation`. Article 49 covers
  occasional transfers alone (EDPB guidelines 2/2018), never a store that keeps data for as long as
  the app runs.
- **What else is refused.** A safeguard where none is needed, or the one that names another
  country's decision, as [what is refused](/personal-data/transfers/#what-is-refused) lists.
- **What counts as another country** is the [legal
  regime](/personal-data/transfers/#when-it-is-a-transfer) each location is under, as `regimeOf`
  names it. A location Bounda does not know is refused rather than guessed.
- **On the record.** The record of processing states each store's location and each transfer,
  30(1)(e). While `storage` declares no location, each store of personal data, and the key wrapper,
  that declares none is a finding there. Each person's export lists the stores kept elsewhere in `stores`, 15(2), and so does the
  header of a tenant's export, 28(3)(g).
- **In a new project,** `create-bounda` writes `"eu"`.

### On Cloudflare

`cloudflare({ jurisdiction: "eu" })` keeps every tenant's Durable Object in the EU, with its events,
read models and keys. See [data location](/adapters/cloudflare/data-location/).

- The keeper objects that hold each tenant's key and forget ledger stay with them, unless
  `durableObjectTenantKeys` or `durableObjectForgetLedger` names [another
  `jurisdiction`](/adapters/cloudflare/data-location/#keepers-in-another-jurisdiction), with the `safeguard` it
  takes.
- Every way Bounda reaches an object follows the jurisdiction. An object or a keeper created
  elsewhere refuses to start, so no tenant has part of its data outside where it is declared.
- A tenant key store in Workers KV declares no location, since Cloudflare does not hold its pairs to
  a jurisdiction. It is refused under one, unless it declares `"global"` with a safeguard of
  articles 46 and 47.

### Why a disclosure keeps its transfer

A transfer is lawful or not when it is made, article 44. So what you tell the person of it, 15(2),
and what you answer for, 5(2), rest on what was true then.

- The database [keeps each disclosure](/personal-data/recipients-over-time/#what-a-disclosure-keeps), and the
  [forget ledger](/personal-data/forget-ledger/) its copy, with the transfer it rested on that day:
  its safeguard, article, regime and partial decision.
- A later change leaves it as it was: a country that leaves or joins the area, an article
  renumbered, a decision amended or struck down.
- A later disclosure under another identity or transfer is recorded beside the first: to another
  country, on another safeguard, on a decision adopted since, or through another implementation. The
  person is told of every transfer their data went through, each with when it was first and last
  made.
- `recipientsOf`, the export, a tenant's export and the counts of forgotten persons hand them over
  so.
- The record of processing is about now: it describes, from the declarations, the transfers the app
  makes, 30(1)(e). The disclosures recorded hold the ones it made.

**From before Bounda kept this.** A migration removed the disclosures, and the counts of forgotten
persons, recorded before the database kept the implementation with each, and their entries in the forget ledger: see [what a disclosure
keeps](/personal-data/recipients-over-time/#what-a-disclosure-keeps). Nothing derives the transfer of an entry
that lacks it. `ledgerDisclosureOf` reads it back as `null`, and the ledger fails the read.

### How the lists stay current

The Bounda project checks `ADEQUATE_COUNTRIES` and `PARTIAL_ADEQUACY` every week, against the
Commission's list of adequacy decisions and against EUR-Lex's record of each decision, read from the
Publications Office's CELLAR.

- A decision repealed, annulled by the Court of Justice or expired fails the check, even before the
  Commission's page says so.
- So does an act in force that reads as a decision Bounda does not know.
- A change reaches the lists in the next release: see [what you see
  then](/personal-data/transfers/#when-the-decisions-change).

## Complaint to a supervisory authority (article 77)

A person may complain to a supervisory authority.

**What Bounda does**

- The export's `rights` always list it, as `complaint`.

**What stays yours**

- Naming which authority.

## Judicial remedies and liability (articles 78, 79 and 82)

A person may go to court against an authority, 78, or against a controller or processor, 79, and is
compensated for damage, 82.

**What Bounda does**

- Nothing.

**What stays yours**

- Naming the remedies of articles 78 and 79.
- The liability of article 82.
