---
title: Forgetting in an immutable log
description: What to do with personal data in events that are never deleted, when keeping it behind a port is enough, when crypto-shredding is the answer, and what Marten, Axon and KurrentDB do instead.
sidebar:
  order: 52
---

An event store keeps every event, forever. That is what makes a rebuild honest, an audit trail
complete and a bug reproducible. It is also what a privacy law such as the GDPR runs into head on:
a person may ask that their data be erased, and a log whose point is to never erase anything has
to answer. The answer is not to delete events. **Decide, for each field, whether it belongs in the
event at all, and when it does, make it unreadable instead of absent.**

## Most personal data does not belong in an event

An event records a decision of the domain. `OrderPlaced` is the fact that customer `c-42` placed
an order for two items; the customer's name, their address and their phone number are not part of
that fact. They are details the shipping provider needs, the invoice shows, the welcome email is
sent to. A command handler that puts them in the event because "they were in the command" has
made the event the owner of data that another part of the system owns.

The first tool is a port. The event carries the id and the data lives behind a port whose
implementation can delete:

```ts
// app/domain/customer/contact-details.ts
export interface ContactDetails {
  save(customerId: string, details: { email: string; phone: string }): Promise<void>;
  find(customerId: string): Promise<{ email: string; phone: string } | null>;
  erase(customerId: string): Promise<void>;
}
```

A command saves the details through the port and returns `CustomerRegistered { customerId }`; a
policy that sends the welcome email reads them through the port when it runs. Erasing the person
is `erase(customerId)` on the store the implementation writes to: a table, a KV namespace, a
profile service. On Cloudflare that store is another binding, a KV or D1 next to the Durable
Object, so the object's SQLite holds nothing to forget. Mathias Verraes calls this
[forgettable payloads](https://verraes.net/2019/05/eventsourcing-patterns-forgettable-payloads):
the event keeps a reference, the referenced data has a lifetime of its own.

This is enough when the data is not needed to replay the past: a rebuilt read model lists the
orders of `c-42` by id, and a query joins the current details through the port when it shows
them. It also keeps the data out of every copy of the stream: backups, the global stream an
operator reads, the events a policy of another aggregate receives.

## When the event has to carry it

Sometimes the data *is* the decision. `AddressChanged` records the address the customer moved to;
`EmailVerified` records which email was verified; a `ComplaintFiled` records what the customer
wrote. Leaving it out makes the event meaningless, and a projection that shows it would have to
call a port, which
[a projection never does](/concepts/projections-call-no-one/). Then the field stays in the
event, and forgetting it has to work on the event itself, in the log, in every backup, without
rewriting anything.

That is crypto-shredding, Verraes's
[throw away the key](https://verraes.net/2019/05/eventsourcing-patterns-throw-away-the-key/):
every person has a key, their fields are stored encrypted with it, and forgetting the person is
deleting the key. The events stay where they were, byte for byte; what they held is noise from
then on, in the live database and in every copy taken before. Bounda does this for you:

```ts
// app/domain/customer/address-changed.ts
import type { Event } from "./+types/address-changed";

export const payload = ({ z, personal }: Event.PayloadArgs) =>
  z.object({ address: personal(z.object({ street: z.string(), city: z.string() })) });
```

`personal` marks a field; the aggregate's id names the person, or a field marked with `person`
does when the event belongs to someone else's aggregate. A process's state marks its fields the
same way, and its instance carries on once they read as `null`. `app.forget("c-42")` deletes the key
and appends `PersonalDataForgotten` to the person's own stream, and
`app.exportPersonalData("c-42")` hands the person every marked field and every sealed error the
store holds of them, and the rows of the read models that name them, for the right of access and
the right to portability. `app.restrict("c-42", { ground: "accuracy-contested" })`, the GDPR's
restriction of processing, keeps the data and nothing else: commands that would read or write it
are refused, reactions wait, queries leave the person's rows out, unless a call names the basis of
article 18(2) it processes them on; `unrestrict` announces the lift so the person is told first,
and the reactions that waited run once it comes. With
`runtime.personalData.retention` the runtime forgets whoever no event has named for that long, the
GDPR's storage limitation, and a process that calls `forget` at its timeout forgets someone once a
purpose of the domain ends. The [guide](/guides/personal-data/) has the rest: the types a
forgotten field takes, what read models have to do, what an export holds, who opened what, what
what a restriction keeps back, how retention counts and where the keys live.

## What forgetting changes for the rest of the app

Forgetting is an event of its own because what the log held has leaked, legitimately, into
everything that was built from it. A read model that projected the address has the address in a
row; a policy that sent it to the shipping provider gave it to a system of its own. Deleting the
key makes the event unreadable and does nothing to those.

So a read model says which of its columns are copies, with `.personal()`, and whose, with
`.person()`, and the runtime seals those columns under the person's key as it seals the events: the
same key deletion that makes the event unreadable makes the row's copy unreadable, in the live table
and in every backup of it, whatever the read model's projections do. The person's export carries
those rows too, since the right of access covers everything kept about them and not only the log. A
column that SQL must sort is kept in the clear on purpose, and then the read model must project
`PersonalDataForgotten`, or the generator fails the build; and every column that can hold text is
marked one way or the other, so no copy sits in one nobody decided on. The runtime's own copies are
its job: [snapshots](/concepts/long-streams/#snapshots), which hold an aggregate's state with its
fields opened, go with the key, in the same transaction. The outside world is told too: a port that
sends personal data out declares its [recipient](/guides/personal-data/#recipients), the runtime
records whose data each call hands it, and tells it, through the port, to erase the contact at the
mailing provider or the profile the search index holds, as [keeping an external
index](/guides/calling-the-outside-world/#keeping-an-external-index) does on the way in.

And every handler that reads a personal field reads it as `T | null`. The `null` is not a style
choice: it is what makes the compiler find every place that assumed the data would always be
there, the projection that copied it into a `NOT NULL` column, the `evolve` that lower-cased it.
A forgotten person's events still fold, still project, still replay; they just carry a hole
where the data was.

## How others do it

- **Marten** rewrites. A masking rule per event type says how to change its members, and
  `ApplyEventDataMasking` runs it over the streams or tenant you choose, updating the stored rows
  in place; projections only show the masked values after a rebuild. There is no key: the
  erasure is destructive, which Marten's own documentation lists as the reason it is still
  considering crypto-shredding for a later version.
- **Axon** shreds. Its Data Protection module, a commercial add-on, marks fields with
  `@PersonalData` and the subject with `@DataSubjectId`, encrypts them on the way to the store,
  and `deleteKey(subjectId)` forgets. After that a `String` reads as a replacement value, `""` by
  default, other references as `null`, primitives as their default. Keys live in a crypto engine
  of its own: a JPA or JDBC table, Vault, a Java key store. Nothing tells the rest of the app
  that a key is gone.
- **KurrentDB**, EventStoreDB's successor, deletes streams. A soft delete hides a stream and
  lets it be reopened; a hard delete leaves a tombstone and the name can never be used again;
  `$maxAge` and `$maxCount` hide events by age or count. All of them hide at read time: nothing
  leaves the disk until a scavenge rewrites the chunks, started by an operator on every node, and
  the store keeps one event per stream to say it existed. Crypto-shredding is left to the
  application; Kurrent's own guidance on the GDPR is a blog post and a webinar.

Bounda's choice sits with Axon's, with three differences. The key is per person, in the same
database as the events, so that forgetting is one transaction, an adapter's backup and restore
keep the two together and a test needs no second store; what makes that safe is envelope
encryption, the practice of AWS and Google Cloud KMS, Rails and Laravel: each key is stored
wrapped under the tenant's key, kept in a store apart from the database and wrapped in turn under
a master key read from the host's environment or kept in a KMS, so a copy of the database opens
nothing without both. Keeping the persons' keys in another store would split forgetting across
two systems; deriving them from the master key would leave nothing
to destroy. The forgotten value is `null`, in the type as in the data, rather than a
replacement the type hides. And forgetting is an event, because the read models and the policies
have work to do when it happens.

## What stays outside

- **Data in the clear elsewhere.** A field marked `personal` in one event and left plain in
  another is readable through the second one. The mark is per field per event, so mark every
  event that carries the data, or carry it in one. A field marked late is not left out: the
  runtime [seals in place](/guides/personal-data/#marking-a-field-later) what was written before.
- **What left the store.** Logs that printed a payload, the external systems a policy wrote to,
  and backups. A backup of the whole database restores the keys too, wrapped: with the master key
  it is a copy of the data of everyone it holds, including a person forgotten after it was taken.
  Every app that declares personal data keeps a [forget ledger](/guides/personal-data/#backups), a
  record of every forgetting outside the database, and forgets those persons again when it starts
  on the restored copy, so a restore is no longer outside; a backup that sits unrestored still is. Rotating the tenant's
  key and retiring the older version once those backups expire makes them unreadable as a whole,
  and forgetting a tenant makes what every copy of its database sealed unreadable at once.
- **Errors.** A dead letter keeps the error a handler threw, its message and stack encrypted with
  the keys of the person the work names, so one that quotes a decrypted field is unreadable once
  they are forgotten; what the stream and the stores keep of a failure is the error's class and
  code. A command's payload marked `personal` is encrypted where it is stored, scheduled or
  dead-lettered, and `forget` cancels it; a payload left unmarked is not.
- **Who read what, outside the client.** Every export, dead letter opened and query of a read
  model with personal fields goes to an [access log](/guides/personal-data/#who-opened-what),
  never sampled, and a read whose record cannot be kept fails. Code that reads a read model's
  tables directly or through `client.raw` reads its sealed columns as ciphertext, and only the
  columns kept in the clear as they are.
- **Encrypted data under the GDPR.** Whether a ciphertext without a key still counts as personal
  data is a legal question Verraes raises and this page does not answer.

## Where to read more

- [Personal data](/guides/personal-data/): the guide, with `personal`, `person`, `forget` and
  the read model's part.
- [GDPR rights in Bounda](/reference/gdpr/): the regulation article by article, what Bounda
  answers and what is left to the app.
- [Your projection should not call anyone](/concepts/projections-call-no-one/), for why the
  data a projection shows has to be in the event.
- Mathias Verraes,
  [Forgettable payloads](https://verraes.net/2019/05/eventsourcing-patterns-forgettable-payloads)
  and [Crypto-shredding](https://verraes.net/2019/05/eventsourcing-patterns-throw-away-the-key/).
- Marten's [protected information](https://martendb.io/events/protection), Axon's
  [data protection](https://docs.axoniq.io/axon-framework-reference/5.1/data-protection/) and
  KurrentDB's [streams](https://docs.kurrent.io/server/v25.0/features/streams) and
  [scavenging](https://docs.kurrent.io/server/v25.0/operations/scavenge).
