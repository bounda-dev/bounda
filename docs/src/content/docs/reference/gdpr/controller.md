---
title: Controller and processor (articles 25 to 39)
description: "What Bounda does for the duties of whoever runs the app: defaults, processors, the record of processing, security and breaches."
---

Articles 25 to 39 are the duties of whoever runs the app, whether or not a person asks for anything.
Bounda covers what the code and the database can do. The contracts, the notices and the assessments
are yours.

## By design and by default (article 25)

Data protection is built in, and the default is the protective choice.

**What Bounda does**

- **Nothing is stored undecided.** A field that can hold text does not compile until it is
  [classified](/personal-data/marking/#fields-that-hold-no-personal-data).
- **Personal fields are sealed** under the person's key, a read-model column too. A column you ask
  to keep in the clear obliges its read model to project the forgetting.
- **Logs and spans carry no error's text**, unless
  [`errorText: "include"`](/reference/observability/#error-text) puts it there, which the record of
  processing flags.
- **Reads are on record.** Every call that hands a person's data out in the clear is recorded, and
  one whose record cannot be kept fails.
- **The runtime's own work goes by default.** Remembered answers, subscribers' last failures and
  resolved dead letters are removed after a [retention that has a
  default](/reference/gdpr/principles/#storage-limitation-51e).
- **The keys and the ledger are kept apart.** An app with personal fields, on a database that
  outlives the process, does not start without a [master key](/personal-data/keys/#a-master-key), a
  [tenant key store](/personal-data/keys/#the-tenant-key-store) and a [forget
  ledger](/personal-data/forget-ledger/).

**What stays yours**

- What each purpose needs, and so what is collected at all.

## Controllers and processors (articles 26 to 28)

You settle with a contract or an arrangement who does what with the data: joint controllers, 26, a
representative in the Union, 27, and processors, 28.

**What Bounda does**

- Each [recipient](/personal-data/recipients/), which an implementation of a port declares, has a
  `kind`: `processor` (article 28), `joint-controller` (article 26) or `third-party`. The record of
  processing lists it.
- The record lists the databases each kind of data is kept in, by adapter, not who hosts them.
- When your app is itself a processor, it [returns or deletes a customer's
  data](#when-your-app-is-the-processor-283), and helps the controller answer its persons.

**What stays yours**

- The processing agreement of 28(3), and the arrangement of 26.
- Naming a representative, 27, if you are not established in the Union. The record leaves it for you to
  fill in.
- The providers the app runs on, such as its database host or Cloudflare. They are processors too,
  and no port declares them.

### When your app is the processor, 28(3)

An app that keeps data for its customers, one [tenant](/personal-data/keys/#tenants) each, is their
processor.

- **Returning the data, 28(3)(g).** At the end of the service you delete or return the data, as the
  customer chooses. [`exportTenant`](/personal-data/handing-back-a-tenant/) returns it, with every
  value opened and nothing held back.
- **Deleting it, 28(3)(g).** [`forgetTenant`](/personal-data/forgetting-a-tenant/) then deletes it,
  in every copy of what was sealed. It refuses while a legal obligation keeps some of it, unless you pass
  `despiteLegalObligations: true`.
- **Helping the controller with its persons' requests, 28(3)(e).** The calls per person, such as
  `forget` and `exportPersonalData`, do that.

What `exportTenant` hands back:

| What | Why it is there |
| --- | --- |
| Every person, event, scheduled command, dead letter, subscriber failure, remembered answer, read-model row and forget ledger entry | It is the controller's data |
| The stores kept in another jurisdiction, and each recipient with its country and the safeguard of a transfer | The controller knows where the data went, and on what each transfer rested |
| For each recipient, how many persons since forgotten were listed with it, and of which categories, never whom | The controller's record of where its data went [stays whole](/reference/gdpr/erasure/#what-is-left-of-its-recipients) |

It comes as JSON Lines, which `readTenantExport` checks are whole. The tenant is
[frozen](/personal-data/freezing-a-tenant/) in every store, so it is one consistent cut that no
write changed while it was read. The access log records it.

## The controller's authority (article 29)

Whoever works on the data does so only as the controller instructs.

**What Bounda does**

- The access log names the [actor](/concepts/ids-causation-and-correlation/#who-acts) of every read,
  and the event store the actor of every change.

**What stays yours**

- Enforcing it.

## The record of processing activities (article 30)

You keep a record of what you process, why, for how long, who receives it and where it goes.

**What Bounda does**

- [`bounda personal-data inventory`](/reference/cli/declaration/#bounda-personal-data-inventory)
  prints it from the app's modules and configuration, opening no database. `--markdown` writes a
  document, and `--json` data that names the version of its format first
  (`PERSONAL_DATA_INVENTORY_VERSION`).
- It exits with `1` while anything keeps the record from being complete, so a CI step fails on it. A
  store of personal data that declares no location is one such thing.
- It names the transfer to each recipient, and of each store kept out of `storage`'s jurisdiction,
  30(1)(e). A `storage` outside the European Economic Area is yours to add.
- It says when each category is to be erased, 30(1)(f). The [access
  log](/personal-data/access-log-changes/) shows that it was, with a
  record for each forgetting the retention commits.

**What stays yours**

- Your name and contact details, and those of your representative and your data protection officer.
- The categories of persons each id stands for.
- The security measures outside the app.
- The record a processor keeps, 30(2). It is organised by the controllers it serves, which Bounda
  does not know: the one it prints is a controller's, 30(1).

### What the record lists

[The record of processing](/personal-data/processing-record/) has each of these in full:

- **The categories**, with the kinds of data they hold, their basis, the special and criminal data among
  them and its condition or authority, their purposes and those the GDPR has rules for, their sources, their retention, and
  the exemptions of 17(3) that keep them past erasure. A retired one is marked so.
- **The automated decisions.**
- **Every event, command, process state and read model that holds personal data**: whose it is, how
  it is kept and where its copies go.
- **The recipients** each implementation of a port declares, those not chosen apart, with their
  country and the regime, safeguard and article of a transfer.
- **What the runtime keeps about persons**, and for how long: dead letters, subscribers' last
  failures and remembered answers among it, with what an export holds back of them under 15(4), in
  the JSON too.
- **The keys**: the master key, the tenant key store and the forget ledger.
- **Where each database and store keeps its data**, as its `location` declares it, and the regime,
  safeguard and article of each one kept out of `storage`'s.
- **The fields marked `notPersonal`, and every field left unmarked.** So it lists every field once.

## Security (article 32)

You protect the data as its risk asks: you encrypt it, keep it confidential, can restore it, and
test that you do.

**What Bounda does**

- **Encryption, 32(1)(a).** Every personal field is sealed with AES-256-GCM, through WebCrypto,
  under a key per person and category. A copy of the database opens nothing without [two other
  keys](#how-the-encryption-is-built) kept apart from it.
- **Key rotation, 32(1)(a).** The master key and the tenant's key
  [rotate](/personal-data/rotating-keys/#rotating-the-master-key) with the app running. After a leak
  of everything at once, every key that seals the data is
  [replaced](/personal-data/rotating-keys/#recovering-from-a-full-compromise) and the data sealed
  again.
- **Confidentiality, 32(1)(b).** The [access log](/personal-data/access-log/) records every call
  that hands a person's data out in the clear. Queries receive the actor, to read only what it may
  see. The [host log](/personal-data/host-log/) records every request refused
  before it reached the app, for its route, its body, its tenant or who made it.
- **Restoring availability, 32(1)(c).** [Backups and restores](/guides/backups/) has the steps for
  each engine. `bounda restore` puts a SQLite copy back under a running app in one transaction.
  After a restore, the runtime forgets again whoever the copy brought back, before a read model
  restored from another moment than the stream serves anything.
- **Testing, 32(1)(d).** [`expectForgotten`, `expectRedacted`, `expectRestricted` and
  `expectTenantForgotten`](/personal-data/testing/) run in any test runner, on a test app or,
  through [`createWitness`](/personal-data/testing/#an-app-built-otherwise), on the app as it boots.

**What stays yours**

- Authentication and authorisation, the network and the hosts.
- The secrets kept where the master key is.
- Who may read the access log.
- What a field kept in the clear exposes, and what you did not mark, which is stored as it comes.
  The [limitations](/reference/limitations/) say what a copy of the database keeps readable, and
  [what the logs do not see](/reference/limitations/#the-access-log), such as a column kept in the
  clear read around the client.

### How the encryption is built

- The persons' keys are wrapped under the tenant's key, which is kept in a [tenant key
  store](/personal-data/keys/#the-tenant-key-store) apart from the database.
- The tenant's key is wrapped under a [master key](/personal-data/keys/#a-master-key), kept in the
  environment or in a [KMS](/personal-data/keys/#a-kms-or-a-vault). Keys are wrapped with AES-KW.
- Read-model columns are sealed too, and found by [blind
  indexes](/personal-data/read-models/#sealed-at-rest).
- A SQLite file is [encrypted whole](/personal-data/keys/#encrypted-database-files) under the
  tenant's key.

## Breaches (articles 33 and 34)

You notify the supervisory authority of a breach without undue delay, where feasible within 72 hours of
becoming aware of it, unless it is unlikely to put persons at risk. You document it, and tell the persons
when the risk to them is high. A processor tells its controller, 33(2).

**What Bounda does**

- It detects no breach and notifies no one. Once you find one, it tells you:

| You need to know | Where it is |
| --- | --- |
| What was readable | A copy of the database alone holds the personal fields as ciphertext, which opens nothing without the tenant key store and the master key. Ids, fields not marked and columns kept in the clear are readable, and the [record of processing](/personal-data/processing-record/) says which those are |
| Whose data was opened through the app | The [access log](/personal-data/access-log/) |
| Whom to tell downstream | [`recipientsOf`](/personal-data/recipients/#telling-the-person) |

**What stays yours**

- Notifying the supervisory authority, 33(1).
- Documenting the breach, 33(5).
- Telling the persons, 34. Whether encryption made the data unintelligible to whoever took it, so
  that they need not be told, 34(3)(a), is your assessment.

### After a key leaks

| What leaked | What to do | What it leaves |
| --- | --- | --- |
| The master key | [Rotate it](/personal-data/rotating-keys/#rotating-the-master-key) | Whoever holds the old one cannot open the tenant key store, once its records are rewrapped |
| The tenant's key | [Rotate it](/personal-data/rotating-keys/#rotating-the-tenants-key), and retire the older version | Whoever holds that version cannot open the persons' keys, once the database's are rewrapped |
| The database, the tenant key store and the master key at once, which exposes the persons' keys themselves | [A reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise) | Nothing written or kept after it opens with the keys taken, a person forgotten or a value redacted before it included |

A reseal runs with the app running. It replaces every person's key and the database's key, seals
again under the new keys everything the store holds of persons, rebuilds the read models, and then
destroys the old keys. What was taken stays readable to whoever took it, and so does a backup taken
before.

## Impact assessment (articles 35 and 36)

You assess the impact of processing that puts persons at high risk, and consult the authority first
when the risk stays high.

**What Bounda does**

- It makes no assessment. The [record of processing](/personal-data/processing-record/) is an input
  to one. It names the categories of special or criminal data, whose processing on a large scale
  calls for one, 35(3)(b).

**What stays yours**

- The assessment, 35, and the prior consultation, 36.

## Data protection officer (articles 37 to 39)

You designate an officer when the law asks for one.

**What Bounda does**

- It names no officer. The record of processing names the categories of special or criminal data,
  which call for one when processing them on a large scale is your core activity, 37(1)(c).

**What stays yours**

- Designating the officer, and what articles 37 to 39 ask of it.
