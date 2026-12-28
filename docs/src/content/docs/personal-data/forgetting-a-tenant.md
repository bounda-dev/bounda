---
title: Forgetting a tenant
description: Destroy one key, and nothing personal of a tenant opens again, backups included.
---

When a customer of yours leaves, every person of theirs goes with them. `forgetTenant` destroys the
tenant's key, so nothing personal of the tenant opens again: not in the database, not in any of its
backups, not in a Durable Object's point-in-time restore.

```ts
await app.forgetTenant("acme");
```

The name must be the tenant the app serves: a `ValidationError` otherwise. While a person of the
tenant holds a key a legal obligation keeps (see [Categories](/personal-data/categories/)), it refuses, since that
data must stay: [hand it back](/personal-data/handing-back-a-tenant/) first, then pass
`{ despiteLegalObligations: true }`. The other
exemptions of article 17(3) do not stop it: they let the controller keep data, without requiring it
to. A category the code took off `legal-obligation` stops it the same way until you [accept the
change](/personal-data/changing-the-declaration/). It resolves to
`{ tenant, forgottenAt, eventId, keyCopies }`; `bounda forget-tenant <tenant> --yes` does the same
from a terminal.

It runs in this order, every step safe to run again:

1. The tenant's record in the tenant key store loses every version of its key and records the
   forgetting, when and under which event id. This is the step that cannot be undone, and the only
   one needed: from here on nothing personal of the tenant opens anywhere.
   A copy of the record left in a store the tenant's configuration no longer names, as a
   [move](/personal-data/rotating-keys/#moving-a-tenants-key-to-another-store) leaves one, still holds the key: once the others
   are done the app removes every copy it reaches, as `removeKeyCopies()` does, and `keyCopies`
   says which it removed, and those left, logged as an error, which calling `forgetTenant` again,
   on this app or one started on the forgotten tenant, tries again. An app that knows the whole
   project, as `boot()` and the CLI create it, reaches every store the project's configurations
   name; one from `createApp` without `project`, as a Durable Object's, the stores its own
   configuration names, `formerTenantKeys` included. `bounda tenant-key status` names a forgotten
   tenant's copies and exits with `2` while one is left.
2. The fences of the [forget ledger](/personal-data/forget-ledger/), the database and every read model's
   database are raised for good, as a [freeze](/personal-data/freezing-a-tenant/)'s are, but `forgotten`: from
   here on no write of the tenant lands from any instance, however long ago it last read the
   tenant, and none ever will. A write that landed before is settled with the rest: a disclosure
   recorded then is among the recipients told, and one the fence refuses never reached its port.
3. The database marks the tenant forgotten, and `TenantForgotten` is appended to the stream
   `bounda:<tenant>`, with the categories the tenant's persons held keys of and the
   [recipients](/personal-data/recipients/) to tell. With a [forget ledger](/personal-data/forget-ledger/), the disclosures
   it holds past what the database applied are recorded again first, as a reconciliation would, and
   those every store a [move of the ledger](/personal-data/moving-the-ledger/) left behind holds, read whole, so
   a recipient the database lost is told too; a store left behind that cannot be read is logged,
   and every recipient the app ever sent through is told, `presumed`. The recipients a start on the tenant
   [frozen](/personal-data/freezing-a-tenant/) declared, which the tenant key store's record holds until the thaw,
   are among them, whichever instance forgets it, and their declaration is written then.
4. Every person's key, the database's key, every snapshot, every remembered answer, every
   subscriber's last failure and every dead letter but those of the notices of the forgetting are
   deleted, failed letters too, since no work of the tenant's is retried again, and every read
   model's rows, but those of a read model whose view says it holds no personal data
   (`holdsPersonalData: false`): what another instance would still open with a key it keeps in
   memory, or a projection kept in the clear, is gone. The table left by a read model [renamed or
   deleted](/personal-data/read-models/#a-read-model-renamed-or-deleted) is dropped.

Once every recipient is told, its notice delivered or its dead letter resolved, the letters of the
notices are deleted, and what the engine keeps beyond the tenant's key goes too: an [encrypted file](/personal-data/keys/#encrypted-database-files)'s keys,
which the record kept under the master key so the notices could still read the file, are
destroyed, and the file and its copies open no more, the app running on an empty database in
memory; the [forget ledger](/personal-data/forget-ledger/)'s entries of the tenant and its marks are removed,
the ids of the persons forgotten, restricted, redacted and disclosed to, from the ledger in force
and from every store a [move of the ledger](/personal-data/moving-the-ledger/) left them in, its marks with
them in each that holds its entries or cannot list its tenants: each of
`formerForgetLedgers`, and, in an app that knows the whole project, each store another tenant's
configuration names, reached as `removeKeyCopies()` reaches tenant key stores, each behind the
tenant's fence; each clear is recorded in the [access log](/personal-data/access-log-changes/) as
`clearForgetLedger`; and a Durable Object empties its storage. A PostgreSQL database stays, every
read model's rows deleted. The ledger's
entries are kept until then because a copy of the database restored before every recipient was
told appends `TenantForgotten` again, and only the ledger says to whom the copy's data went after
it was taken; once everyone was told, no copy needs them: the tenant key store's record of the
forgetting is what refuses every copy, and a person in one opens nothing without the tenant's key.
Until then the instance that tells the recipients prunes the ledger past [`keepFor`](/personal-data/ledger-upkeep/#keeping-the-ledger-short)
as a running tenant's reconciliation does, and `bounda forget-ledger prune` while none runs. The ledger's fence is raised again before the clear, should the ledger not have answered
at the forgetting, and outlives the clear, so no entry lands after it. The app logs each step:

```
tenant forgotten: its recipients are told, and its forget ledger cleared
```

A ledger that fails to clear logs an error and is cleared again 30 seconds later, and so is a store
left behind, or one a tenant's configuration names that could not be listed, which keeps the
storage until every store is cleared.

From then on the app serves nothing: every command, query, export and other call rejects with
`TenantForgottenError` (`TENANT_FORGOTTEN`), recorded in the [host log](/personal-data/host-log/) as
`tenant-forgotten`, and a Worker from `createWorker` answers `410`. Another
instance sees it within `TENANT_CHECK_INTERVAL_MS` or at its first key it can no longer read, and
does the same; until then its reads may still open what its cached keys open, but every write it
makes is refused by the fences, the ledger's included, so nothing it does lands after the
forgetting, nor after the ledger's clear. The worker only tells the recipients: each port that was disclosed data of any of the
tenant's persons, or may have been, gets its `onTenantForgotten`. An app that starts for a forgotten
tenant runs steps 2 and 3 again, so a forgetting cut short by a crash finishes, and a database
restored from a copy taken before it is forgotten again, `TenantForgotten` included, with the id
and time the record keeps. Its recipients are read from the copy, with the disclosures the ledger
holds past what the copy applied; an app without a ledger, or whose ledger cannot be read then,
cannot tell what the copy lost, so every recipient the copy declares, the implementations chosen
earlier included, and those of the ones chosen now are told, `presumed`, and the
error is logged:

```
the forget ledger could not be read for the disclosures the database lost: every declared recipient is presumed to hold the tenant's data
```

A restore found under the running app does the same, and the ledger, if already cleared, adds no
one: every recipient was told by then.

What stays is what was never personal: the events' types, ids, streams and times, the ids of the
persons, and every field the registry does not mark `personal()`, as it is, since Bounda does not
know it describes anyone; personal fields stay as ciphertext no key opens. Mark everything that
describes a person, or a field kept in the clear stays readable after the tenant is gone. A read
model's rows go with the forgetting, but a backup of a read model's database taken before keeps
fields not marked `.personal()` in the clear until it is restored and an app starts on it (see
[Limitations](/reference/limitations/)). What your app does next is yours: delete the database once
nothing needs its skeleton, the tenant's Durable Object with `deleteAll()`, its PostgreSQL schema,
its SQLite file, once its recipients are told, its ledger cleared and its files' keys destroyed:
nothing else does that for a tenant whose app never starts again, and a file deleted while the
record still keeps its keys leaves every copy of it open to the master key. Nor does the runtime
reach `bounda.audit.ts`: the [access log](/personal-data/access-log/)'s records of the tenant, which its
`onPersonalDataAccess` received with the tenant's name, and the [host log](/personal-data/host-log/)'s,
which name it in `tenant`, are kept or deleted there, as the sink's retention says.
`app.status().forgottenTenant` says it, as `{ recipientsTold, forgetLedgerCleared,
fileKeysDestroyed }`, `forgetLedgerCleared` `null` for a configuration that names no ledger, in
force or former, and `true` once the ledger in force holds nothing of the tenant and this instance
cleared the stores left behind, and `bounda status` prints
`forgotten tenant: recipients told, forget ledger cleared, no file key kept; the database may be
deleted` once all are; `null` while the tenant is not forgotten. The tenant key store keeps the
record of the forgetting, which is what tells a restored copy to forget again, so keep it at least
as long as any backup of the tenant, and never restore it to before the forgetting, which would
bring the tenant's key back.

## Telling the recipients

A recipient's port module exports `onTenantForgotten`, beside its other handlers, and receives the
event and `persons()`, which lists in pages the ids of the persons whose data went through the
implementation it is handed, once for each implementation that received some:
erase every one of them. With `presumed`, the port was declared after data existed, so it may
hold data no disclosure recorded, sent by a version of the port from before its declaration: erase
whatever it holds of the tenant, not only the persons listed.

```ts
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

The notice follows the rules of every other (see [Who is told, and how](/personal-data/recipients/#who-is-told-and-how)): retried
on failure, held in a dead letter when it gives up, which `retry` sends again even though the
tenant is forgotten.
