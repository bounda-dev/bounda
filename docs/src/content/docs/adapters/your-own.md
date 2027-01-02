---
title: An adapter of your own
description: Run Bounda on another database. The stores to implement, the contracts that prove them, and what each one must keep.
---

An adapter of your own runs Bounda on a database none of the [adapters here](/adapters/) knows. It
implements the stores `@bounda-dev/core/adapter` declares, and proves them with the contracts of
`@bounda-dev/core/adapter/testing`.

**Over a SQLite engine**, you write none of the stores: `createSqliteAdapter`, from
`@bounda-dev/core/adapter/sqlite`, builds a complete adapter from any SQLite connection
([SQLite](/adapters/sqlite/)).

**Over another SQL engine**, `@bounda-dev/core/adapter/sql` has statements and stores to build on. The
sections below name the ones that cover each part.

## Proving it

Each contract is a suite that Vitest runs against a store, or an adapter, you open. Every adapter here
passes them:

```ts
import { deadLetterStoreContract, eventStoreContract } from "@bounda-dev/core/adapter/testing";

// A new, empty database each time.
const openStorage = () => myAdapter({ database: emptyDatabase() }).createStorage();

eventStoreContract({ create: openStorage });
deadLetterStoreContract({ create: openStorage });
// and the rest, below
```

| It proves | Contracts |
| --- | --- |
| Each store | `eventStoreContract`, `snapshotStoreContract`, `checkpointStoreContract`, `inboxLedgerContract`, `schedulerContract`, `idempotencyStoreContract`, `deadLetterStoreContract`, `subscriberFailureStoreContract`, `personStoreContract`, `personalKeyStoreContract`, `recipientStoreContract`, `acceptedDeclarationStoreContract` |
| Transactions across them, and the tenant's fence | `storageTransactionContract`, `tenancyContract`, `tenantFenceContract` |
| The tables, and their upgrades | `storageSchemaContract`, `latestSchemaContract` |
| Read models | `tableContract`, `viewContract`, `readModelTransactionContract`, `readModelRebuildContract`, `restrictedReadsContract`, `restrictedSqlContract`, `keptValuesContract` |
| What uses the whole adapter: exports, the access log, retention and inspection | `personalDataExportContract`, `tenantExportContract`, `accessLogContract`, `deadLetterRetentionContract`, `subscriberFailureRetentionContract`, `inspectionContract` |
| A tenant key store and a forget ledger, if it has them | `tenantKeyStoreContract`, `forgetLedgerContract` |
| That an app opened only to be read writes nothing | `appReaderContract` |
| A restored backup | `restoreContract` ([how to run it](/guides/after-a-restore/#for-adapter-authors)) |
| That the app, inside a transaction, reaches the database through it alone | `withinTransactionContract` |

## What every write respects

Every write of every store is refused behind the [tenant's fence](/personal-data/freezing-a-tenant/), as
`append` is. Below, "a fenced write" is one of these.

A transaction's stores stage their writes with the rest of the transaction: all of them land, or none.

## Opened only to be read

`Adapter.readOnly()` gives an adapter over the same database that writes nothing. It is what
[`createAppReader`](/guides/opening-to-read/) opens, and so the CLI's commands that only look.

- It creates and migrates no table. Opening a database without them, or with older ones, throws
  `ConfigurationError`.
- Every write of its stores rejects with `ReadOnlyError`, `transact` included. Have the engine refuse them
  too if it can, as a read-only transaction does.
- A read model whose table lacks a field the code declares opens, and only reading its rows is refused.
  So does one in a database without Bounda's tables: its checkpoints read as never set.
- An adapter made from another by spreading it, `{ ...postgresql(), createStorage }`, keeps the original's
  `readOnly`, so give it one of its own.

Over SQL, `readOnlyDatabase`, `checkSchemasCurrent`, `readModelToRead` and `rowsAsDeclared` in `@bounda-dev/core/adapter/sql`
do each part. `createSqliteAdapter` has it already.

## Event types

A start reads what the store keeps of each event type to check it against the code.

### The marks of a type

The [personal marks](/personal-data/marking/) each event type had, as sets told apart by aggregate type, type
and fingerprint:

| Method of `EventStore` | What it does |
| --- | --- |
| `recordMarks` | Records each set once. A set is never removed |
| `marksOf` | Reads them back in the order they were first recorded, for one type or for every type |
| `recordSealed` | Raises a set's `sealedThrough` to the position given |

- **`holds`.** When a set recorded with `holds` is given again with more fields, `recordMarks` widens it by
  them, in code-point order. A set recorded without `holds` stays without.
- **`sealedThrough`.** `recordSealed` never lowers it, and clears it on the type's other sets sealed no
  further. So the set sealed last holds the highest.
- `recordMarks` and `recordSealed` are fenced writes, and a transaction's event store stages them with the
  rest.

### Which types begin a state

`EventTypeMarks.begins` is recorded with a set. A set given with it raises it on one already recorded, and
nothing lowers it. `marksOf` reads it back on every set.

### Which kinds opened a stream

`StoredEventType.opened` is set, and never taken back, once one of these happens to an event of the kind:

- it is appended at version 1 of its stream;
- it is appended as the first event the runtime did not write (`metadata.system` not true), after only the
  runtime's own;
- a `reseal` writes one there.

`streamHeadStatement` and `openedEventStatement`, in `@bounda-dev/core/adapter/sql`, read what an append and a
reseal need for it.

## The names of every lineage

The names each event, command, aggregate and process has had:

- **`EventStore.lineageNames`** reads every name recorded, each once, in any order, from the store on every
  call.
- **`EventStore.recordLineage`** records the names given in one transaction, by kind, scope and name together.
  It is a fenced write:
  - a name not recorded is added, and one recorded takes the identity and role given;
  - the last of a name given twice counts;
  - none is ever removed.

It writes them in the code-point order of kind, scope and name, so two starts recording at once never wait on
each other in a loop. The store checks nothing between names: what a start records, and refuses, is the
runtime's.

Over SQL, `lineageNamesTableStatement`, `recordLineageStatements`, `selectLineageNamesStatement` and
`lineageNameOfRow` in `@bounda-dev/core/adapter/sql` cover it.

## Personal data

### The declaration accepted

`Storage.acceptedDeclaration`, and a transaction's, keeps the
[declaration the database accepted](/personal-data/changing-the-declaration/). `get` reads it whole, and `put`,
a fenced write, replaces it whole, what newer code wrote in it included. It is the runtime's, so the store
reads nothing in it.

Over SQL, `createSqlAcceptedDeclarationStore` and `acceptedDeclarationTableStatement` in
`@bounda-dev/core/adapter/sql` cover it.

### A key kept from the start

`PersonalKeyStore.keep` stores a new key as one a forgetting already kept, with the `since` and
`lastActiveAt` it is given, beside the key in force and others kept of the category, and records the
category as `add` does. It is never the key in force, and one the person already holds under that
fingerprint is refused. The runtime calls it for what a forgetting had
kept, when its field [moves to another category](/personal-data/changing-the-declaration/#changing-a-category).
A custom adapter adds it; the storage contracts cover it.

### The categories a write names

`PersonalKeyStore.recordCategories` records [categories](/personal-data/categories/) in the catalogue
`recordedCategories` reads, as `add` records a key's. It is a fenced write, in the transaction when called
inside one. Recording one again changes nothing.

A migration over SQL records the categories that the writes already in a store name, with
`fillNamedCategoriesStatements` from `@bounda-dev/core/adapter/sql`.

## Dead letters

`StoredDeadLetter.instanceId` is the instance a process's letter failed in. The store keeps it and reads it back
as given.

## Rows that do not say whom they were copied from

A read model keeps `<field>__from` beside each `<field>__key` since 0.9.0, for [whom a value was copied
from](/personal-data/read-models/#rows-from-before-090). When `Adapter.createReadModel` adds the first
to a table that already had the second, it sets the checkpoint `unsourcedMark(name)`, from
`@bounda-dev/core/adapter`, to 1 in the same transaction. The runtime then rebuilds the read model
before it serves it, and removes the checkpoint.

`Adapter.rebuildReadModel` starts from a fresh shadow, too, when the one a paused rebuild left has other
fields than those it is given.

`restoreContract` and `readModelRebuildContract` cover them. Over SQL, `lacksSources` and
`sameColumns` in `@bounda-dev/core/adapter/sql` tell each from the table's columns.

## Dropping a read model

`Adapter.dropReadModel` removes the table of a read model the app
[no longer declares](/personal-data/read-models/#a-read-model-renamed-or-deleted), and the shadow a paused
rebuild left. In one transaction, a fenced write:

1. It takes the lock named `subscriber`, then the one `rebuildFencing(name)` names.
2. It runs `decide` with the transaction's checkpoint store, and resolves what `decide` did.
3. It drops both tables when that is `true`. A table that something of the app's own depends on, such as a view,
   may stay if it is left empty. When `decide` throws, what it wrote rolls back.

`readModelRebuildContract` covers it. Over SQL, `dropReadModelStatements` in `@bounda-dev/core/adapter/sql` has the
statements.

## Stores inside a transaction

Two stores of `StorageTransaction` write with the transaction's other writes, or not at all.

**`checkpointStore`** writes checkpoints. Transactions run one at a time, so no other transaction writes a
checkpoint the work reads until it ends. The runtime relies on that twice:

- it takes the backfill's lease in one transaction;
- it records a walk's sets sealed only in a transaction that finds no lease of other marks taken since the walk
  read them.

**`subscriberFailures`** records, resolves, reseals, removes and clears a subscriber's last failure. The
dispatcher files a failure in the transaction that reads whom its event names. So a walk that seals a retired
type's marks meanwhile cannot leave the failure sealed for someone else.

## Coming from an adapter before 0.6.0

Everything from [event types](#event-types) down is new in 0.6.0, but for the rows that do not say whom
they were copied from. An adapter written for an earlier Bounda
does not type-check against it until it has these methods and fields, and does not pass the contracts until it
keeps what they hold.
