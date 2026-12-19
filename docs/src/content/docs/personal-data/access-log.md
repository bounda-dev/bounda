---
title: Who opened what
description: A record of every time the app opened someone's data, erased it or refused to.
---

Accountability asks to know who opened whose personal data. Every operation that hands out a
person's data in the clear records it, once per call, and an export once more as it starts; every
operation that [erases, restricts or redacts](#erasures-restrictions-and-redactions) it records
itself too:

| Operation | `persons` | `detail` |
| --- | --- | --- |
| `exportPersonalData` and `streamPersonalData`, as each starts and as it ends | the person, and with `includeWithheld`, after them, everyone else whose data the values it opened in spite of [article 15(4)](/personal-data/exporting/#someone-elses-data) may quote | `{ exportId, redactions, events, scheduledCommands, deadLetters, subscriberFailures, answers, readModelRows, recipients, withheld, includeWithheld }`: the export's id, the same in both records, how many of each it handed out by then, before it failed or was cancelled for one that did, how many of those held a value back under article 15(4), or opened it with `includeWithheld`, and whether it was asked for with it |
| `exportTenant`, as it starts and as it ends | the first persons it handed out, `MAX_ACCESS_PERSONS` at most, none at its start, and `personCount` all of them so far | `{ exportId, persons, recipients, forgottenRecipients, events, scheduledCommands, deadLetters, subscriberFailures, answers, readModelRows, forgetLedgerEntries }`: the export's id, the same in both records and in its header, and how many parts of each kind it handed out by then |
| `recipientsOf` | the person | `{ recipients }`, how many; `null` when it failed |
| `disclosure`, a call to a [recipient's](/personal-data/recipients/) port | those whose data of the recipient's categories the work read | `{ recipient, handler, categories }`: the port with the implementation the data went through, such as `customer.mailer.mailchimp`, the command, policy, process or query, and the categories recorded as disclosed |
| `recipientNotice` | no one: `personCount` is 1, the person `eventId` is about, 0 for a forgotten tenant | `{ recipient, event, eventId, categories, superseded }`: the port with the implementation whose recipient was told, of what, ids and categories alone |
| `deadLetters.list` | those the letters name | `{ letters }`, how many |
| `deadLetters.get`, `retry`, `discard` | those the letter names | `{ letter }`, its id |
| `subscriberFailures.list` | those the failures' events name | `{ failures }`, how many |
| `subscriberFailures.get` | the one the failure's event names | `{ subscriber }`, its name |
| a query of a read model with fields marked `.personal()`, or of one with a field marked `.person()` that names `includeRestricted` | those the `person` field names in the rows the query read | `{ query, readModel }` |
| `command`, `policy`, `process` | the restricted persons whose data it read on its [basis](/personal-data/restricting/#processing-restricted-data-anyway) | `{ handler }`, the command's type or the policy's or process's key |

Each record is
`{ operation, actor, persons, personCount, at, outcome, errorName, errorCode, restricted, detail }`,
and a query's adds `unattributed`. `restricted` is `{ basis, persons, personCount }` for a call that read
restricted data on a basis it named, `includeRestricted` or `processRestricted` or a module's
`restricted`, the persons whose restricted data it opened, and `null` for every other: `actor` is the client's, from
[`as`](/concepts/ids-causation-and-correlation/#who-acts), and `null` for a client that names
nobody; `persons` names each person once, in the order read, and at most `MAX_ACCESS_PERSONS` of
them, with `personCount` saying how many there were in all, so a query that lists every customer
gives a bounded record; `at` is the app's clock; `outcome` is `ok` when the call handed its result
out, `failed` when it rejected after reading, since its error may quote what it read, as a
handler's `cannot reach ana@example.com` does, and `refused` when it rejected before it opened
anything: an argument that does not validate, an `includeRestricted` that is no basis, a read
model whose database is [not served](/guides/backups/#read-models-in-another-database), a
dead letter already settled or not there, a read of stored letters or failures, still sealed, that
failed. A refused call names no one, since it opened nothing,
but the person an export or `recipientsOf` was asked for, and keeps in `restricted` the basis it
named, when it is one. A `get` of a dead letter or a subscriber's failure that finds none is
recorded `ok`, naming no one, as a query that matches no row is. So every call of an operation in
the table leaves a record however it ends, as every call that [changes personal
data](#erasures-restrictions-and-redactions) does, whose record names no one. An export's is `started` in the record written
before it hands anything out, then `ok`, `failed`, or `cancelled` when the reader of a [streamed
export](/personal-data/exporting/#a-long-history) stopped before its end, having been handed part of it: a `started` with no
end of the same `exportId` is one whose reader left it, or whose process died, part way; one
refused before it read has a single record, `refused`. A `failed` or `refused` record names what
the call rejected with as a log line does, `errorName` its class and `errorCode` the `code` of an
error of Bounda's, such as `READ_MODEL_RESTORING`, `RESTORE_UNRECONCILED` or `VALIDATION_FAILED`,
`null` for any other; both are `null` on every other record. Never its message: it may quote what
was read, and the log outlives the traces that carry it.

A query is matched to its read model by the module's place, and to its persons by the rows it
read through its `table` or `client`, in `repository` and `handler` alike, not by its result: a
handler that reshapes the rows into another object still handed their data out. So a query that
reads rows and answers only a count is recorded too, with those persons, and one that only calls
`table.count()` is recorded with none. A query whose `repository` or `handler` throws is
recorded as `failed`, with the persons of the rows it read until then. A query that takes
`client.raw`, the driver itself, reads its fields [sealed at rest](/personal-data/read-models/#sealed-at-rest) as ciphertext,
which opens for no one, but those [kept in the clear](/personal-data/read-models/#in-the-clear) as they are: on a read model
with such a field it is recorded with `unattributed: true`, which says that `persons` names only
those of the rows read through `table` and `client`, and whose rows it read through the driver is
unknown. A query that composes another
records nothing of its own unless its read model has personal fields; the one it calls records
itself, as the same actor. A query receives that actor too, in its `repository` and its `handler`,
so it can read only what whoever asks may see: see [Queries](/guides/read-models/#queries). What
the log does not see is in [Limitations](/reference/limitations/#the-access-log).

Without anything more, each record goes to the app's logger at `info`, with the message
`personal data accessed` and the record as its fields. Where it should go instead, a log pipeline
kept apart, a SIEM, a table in another database, is `bounda.audit.ts`, at the project root beside
`bounda.config.ts`:

```ts
// bounda.audit.ts
import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = async ({ access, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(access) });
};

// Where the host log goes: see Refused requests.
export const onHostRejection: Audit.OnHostRejection = ({ rejection, logger }) => {
  logger.info("request refused", { ...rejection });
};
```

The generator puts it in the registry, which checks it against `AuditModule`, and the app refuses
to start when it does not export both functions, so every host gets it: `boot()`, `createApp`, the
Durable Object, React Router. It receives the record with the host's `env`, the `tenant` and the
app's logger, as a port's `create` does. A test app never calls it: `createTestApp` sends the
records to its `logger`, or to the `onPersonalDataAccess` the test passes. It runs once the call
has read and before it settles, whether it then hands its result out or rejects, or as it is
refused before it reads, and for an export also before its header goes out, and the call waits for
it. When it throws, the call rejects with
that error, handing out neither its result nor its own error, and an export whose start it fails
to record hands out nothing: data handed out without its record is what an access log exists to rule out,
so a sink that is down stops the reads it would have recorded. A retry or a discard of a dead
letter acts first, so that its record can say how it went: with the sink down, the retry or the
discard is done, and the call still rejects without the letter. A hook that would rather let the
reads through catches its own failure and keeps the record somewhere else.

The records are never sampled, unlike a trace, and nothing is written to the store by default:
it would be a write on every read, and a record that names a person is personal data that
`forget` would then have to reach. A logger that drops `info` drops them too.

## Erasures, restrictions and redactions

A right honoured is accountable too: the controller must be able to show that a person was
forgotten, restricted or corrected when they asked, and that the retention forgot whom it was due
to. Each operation that does it is recorded, once per call however it ends, and once per change
the runtime makes on its own:

| Operation | `personCount` | `detail` |
| --- | --- | --- |
| `forget`, a call on a client or by a policy's or process's run, and each forgetting the [retention](/personal-data/retention/) commits, `actor` `null` | 1 once it forgot | `{ eventId, reason, whole, categories, retained, expired, cancelledCommands, removedDeadLetters, recipients, handler }`: the `PersonalDataForgotten` it appended, or the one a reconciliation committed for it meanwhile, what it forgot and kept, how many scheduled commands it cancelled, dead letters it removed and recipients it is to tell, and the policy's or process's key, `null` for a client and the retention |
| `restrict` | 1 when it appended | `{ eventId, ground, categories }`: the `ProcessingRestricted` it appended, `null` when it added nothing, `categories` `null` for the person as a whole |
| `unrestrict`, and the lift the runtime makes once an announced notice runs out, as the actor who announced it | 1 when it appended | `{ event, eventId, ground, categories }`: the `ProcessingRestrictionLifted` or `ProcessingRestrictionLiftAnnounced` it appended, `null` both when there was nothing to lift, `ground` `null` for every ground |
| `redact` | 1 when it appended | `{ eventId, events, fields, categories, cancelledCommands, removedDeadLetters, recipients }`: the `PersonalDataRedacted` it appended, `null` when nothing was left to redact, and how many events and fields it sealed |
| `forgetTenant`, on a live app and on one started on a forgotten tenant, and the forgetting a call made and [recorded nothing of](#a-forgetting-recorded-once), as that call's actor | 0 | `{ eventId, takenOver, keyCopies }`: the `TenantForgotten`, the same on every call, `takenOver` `true` in the record an instance took over from the call, and how many copies of the tenant's key it `removed`, left `refused` and tenants it left `unreached` looking for them |
| `forgetAgain`, as [`bounda forget --from`](/reference/cli/#bounda-forgotten-and-bounda-forget---from) runs it | how many it forgot | `{ entries, forgotten }`: how many it was given, and forgot by the time it settled |
| `applyAgain`, as [`bounda forget-ledger apply`](/reference/cli/#bounda-forget-ledger-stranded-and-bounda-forget-ledger-apply) runs it | how many persons it applied an entry of | `{ entries, forgettings, restrictions, redactions, disclosures, held, reconciled, inapplicable }`: how many it was given, and what it did of them by the time it settled, as `AppliedAgain` tells each |
| `reconciliation`, each one that [applied entries of the forget ledger again](/personal-data/forget-ledger/#what-the-runtime-does-with-it), `actor` `null` | how many persons it applied an entry of | `{ forgettings, restrictions, redactions, disclosures, intended }`: what it applied of each kind, `intended` of them intentions whose commit had never happened; one that applied nothing is not recorded |
| `retireTenantKeys` | 0 | `{ versions, files }`: how many versions of the tenant's key it destroyed, and keys of its database files, with what was wrapped or encrypted under them |
| `reseal`, `actor` `null`: the keys a [reseal](/personal-data/rotating-keys/#rotating-the-tenants-key) destroys, once nothing sealed under them is left | 0 | `{ personKeys, databaseKeys }`: the persons' keys it replaced, destroyed in its last transaction, and, in a record of its own, the database's previous key, once the last answer filed under it expired |
| `pruneForgetLedger`: [`pruneTenantForgetLedger`](/personal-data/ledger-upkeep/#keeping-the-ledger-short), as `bounda forget-ledger prune` runs it, the prune of the app's periodic reconciliation past `keepFor`, and the prune of the keeper of `@bounda-dev/cloudflare` on its alarm, `actor` `null` for both | 0 | `{ before, entries, named, former }`: no entry older than `before` is left, `entries` is how many it removed, `named` whether the store is the one the configuration names, and `former` whether it names it among `formerForgetLedgers`, as the app's periodic reconciliation prunes each it reads; the runtime's prunes are recorded only when they removed an entry, one record a store |
| `expireForgetLedger`: the entries of a ledger of your own that erases them on its own, [without `prune`](/personal-data/ledger-upkeep/#keeping-the-ledger-short), each recorded as it is written, since no code runs when the store erases it, `actor` `null`, an intention and its committed copy each | 0 | `{ entries, expiresFrom, expiresUntil }`: how many it gave an expiration, and when the first and the last of them go, as `keepFor` sets them; `failed` when a write rejected once it may have landed, with what it was writing |
| `clearForgetLedger`, `actor` `null`: the runtime's clear of a [forgotten tenant](/personal-data/forgetting-a-tenant/)'s entries and marks from a forget ledger's store once every recipient is told, one record a store, the ledger in force included | 0 | `{ namedBy, former }`: the tenant whose configuration names the store, the forgotten one for the ledger in force, and whether it names it among `formerForgetLedgers`; `ok` once the store holds nothing of the tenant, `failed`, with `detail` `null`, when the clear failed, tried again 30 seconds later |
| `acceptPersonalDataChanges`, as [`bounda personal-data changes --apply`](/personal-data/changing-the-declaration/) runs it | 0 | `{ categories }`: those whose change of declaration it accepted |
| `purgeDeadLetters`, `actor` `null`: a pass of the [retention of dead letters](/guides/dead-letters/#keeping-resolved-letters) that removed any | 0 | `{ letters }`, how many it removed, resolved ones past the retention and held ones no restriction keeps any longer |
| `purgeSubscriberFailures`, `actor` `null`: a pass of the [retention of subscriber failures](/reference/configuration/#subscriber-failures) that removed any | 0 | `{ failures }`, how many it removed |
| `removeStaleTenantKeys`, and the app's own `removeKeyCopies`, `actor` `null`, as a start and `createWorker`'s `scheduled` run it: one record a copy of a tenant's key it judged, given to the hook with the copy's tenant | 0 | `{ namedBy, former, despiteLostKeys, despiteForgetting, moved, named, lost, retired }`: the tenant whose configuration names the store that held the copy, among its `formerTenantKeys` when `former`, whether the copy, the tenant's only record, was `moved` into the store its configuration names first, `failed` when it was and then left, and, once removed, what the store the tenant's configuration names held, `forgotten`, `anew` (a live record, the copy holding the tenant's forgetting), `holds` or `differs`, and how many versions of its key and keys of its files went with the copy that it neither holds nor retired, `lost`, and that it retired, `retired`, each `{ versions, files }` |

The outcome follows the reads': `ok` once it changed what it changed, or found nothing to change;
`refused` when it rejected before it changed anything, an argument that does not validate, a ground
article 18(1) does not name, a tenant that is not the app's, an `actor` that `as` would refuse,
which the record then leaves out; `failed` when it rejected once it may have changed something,
such as a forgetting whose intention went to the forget ledger first, which the reconciliation then
commits, recorded again as it does. The record of a single change has `detail` `null` unless `ok`;
that of a call or a pass that counts says how many by the time it settled. The runtime's own work,
the retention, a lift, a reconciliation, a policy's `forget`, is recorded once it commits: one that
fails changed nothing, and is tried again. A policy that calls `forget` twice for the same person
forgets once, and is recorded once.

None of these records names the person: `persons` is empty, and `personCount` says how many it
changed, 0 in the record of a prune, a purge or keys destroyed, whose `detail` counts what went. Its `eventId` is the event the store keeps of the change, which names the person for as
long as the store keeps it, and ties the record to the notices its recipients were told by:
whoever holds the store can find whose it was, and whoever holds the log alone cannot. A log that
named whom it forgot would keep, out of `forget`'s reach, the very id the forgetting was asked to
end; the [GDPR reference](/reference/gdpr/#erasure-article-17) says why the event's id is enough.
A notice to a recipient names no one either, whatever it told of.

A change is done once it commits, so a hook that throws cannot undo it: the record it failed to
take goes to the app's logger at `error`, under `personal data access unrecorded`, as `{ access,
errorName, errorCode }`, with the hook's error named as every log line names one, quoted only
under [`runtime.telemetry.errorText`](/reference/observability/#error-text) or `BOUNDA_ERROR_TEXT`,
and counted in [`bounda.access_log.unrecorded`](/reference/observability/#who-opened-personal-data)
for an alert to catch. A call then
rejects with the hook's error, the change made, as a dead letter's `retry` does; work of the runtime goes on, since an erasure that waited on an audit sink would keep data
past its time. A refused call changed nothing: its record failing only rejects it.
`removeStaleTenantKeys` and `pruneTenantForgetLedger`, which run outside an app, take the
`registry` whose `bounda.audit.ts` receives their records, `logger` and `actor`, and the `errorText`
their host resolves; `bounda tenant-key remove-stale` and `bounda forget-ledger prune` pass them,
`--actor` among them. So does `createBoundaKeeper`, whose alarm prunes a ledger kept in a keeper:
it takes the `registry`, and the `logger` the records go to without `bounda.audit.ts`. A host of its
own whose store prunes itself records each prune through `forgetLedgerPruneLogOf`. What a process
that dies between a change and its record leaves is in
[Limitations](/reference/limitations/#the-access-log).

### A forgetting recorded once

A tenant's forgetting is the one change no call can make again: its key is gone. So its record
cannot depend on the process that asked for it living long enough to write it. The tenant key
store keeps, with the forgetting, its record until the access log took it: who asked for it, and
which instance takes the record until when, the one that asked first. That call records it, as
every call is recorded, and has the tenant key store drop it. When the call never does, because
its process died once the key was destroyed, any instance of the tenant's app that settles the
forgetting, one that runs into it or one that starts on it, takes the record over once the call's
claim ran out, as long as a lease: as it settles it, or, while the claim holds, on a later pass of
its background work, which an instance with `role: "web"` does not run, removes the copies of the tenant's key the call never reached,
and records it as the call's actor, `takenOver: true`. Whichever process dies and however many
instances settle it, the forgetting is recorded once: an instance takes the record only while it
holds it, and the others leave it. A hook that fails to take the call's record leaves it for
another instance to take again. Only a process that dies after the hook took the record and
before the tenant key store dropped it, or a tenant key store that does not answer then, leaves
one more, with the same `eventId`, which a sink that
keeps one record per `eventId` folds into one. The actor is kept in the tenant key store until
then, and goes with it.

## Refused requests

The access log sees the calls that reach an operation reading personal data. A request refused
before that, because of its route, its body, its tenant or who makes it, goes to a log of its own,
the host log, one record per refusal:

| `reason` | Refused by | When |
| --- | --- | --- |
| `no-route` | the Worker of `createWorker` | the path names no route it serves |
| `method-not-allowed` | the Worker | the route takes `POST` |
| `payload-too-large` | the Worker | the body is over `maxPayloadBytes` |
| `invalid-json` | the Worker | the body is not JSON |
| `tenant-unresolved` | React Router's host, the Worker | the tenant function threw, or named no store |
| `actor-unresolved` | React Router's host, the Worker | the actor function threw, as one does that refuses a request without a session or redirects it to sign in |
| `actor-invalid` | React Router's host, the Worker, the Durable Object | [`as`](/concepts/ids-causation-and-correlation/#who-acts) refused what the actor function named |
| `unknown-command`, `unknown-query` | the Durable Object | no command or query of that name |
| `tenant-forgotten` | the app, on every host | the tenant was [forgotten](/personal-data/forgetting-a-tenant/) |
| `tenant-frozen` | the app, on every host | the tenant is [frozen](/personal-data/freezing-a-tenant/), and the call writes |

Each record is `{ at, tenant, reason, target, actor }`: `at` on the clock of whoever refused it;
`tenant` the store the request was for, `null` when it was refused before its tenant was known;
`target` what it asked for, the route's pattern in React Router (`/orders/:orderId`, never the
path), `commands/<name>` or `queries/<name>` for the Worker, `null` for a path that names no route,
`commands.<name>` or `queries.<name>` for a command or query, or the client's operation, such as
`exportPersonalData`; `actor` who made it, as the access log names them, `null` for nobody, for a
request refused before its actor was known, and for one whose actor was refused, since what `as`
refuses may be what must not be kept, such as an email. Ids and names alone: never the path, the
body, a header or the error's message.

Without anything more, each record goes to the host's logger at `info`, with the message
`request refused` and the record as its fields. With `bounda.audit.ts`, it goes to `onHostRejection`,
which the module exports beside `onPersonalDataAccess`: the app refuses to start without both.

```ts
// bounda.audit.ts
import type { Audit } from "./.bounda/types";

export const onPersonalDataAccess: Audit.OnPersonalDataAccess = async ({ access, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(access) });
};

export const onHostRejection: Audit.OnHostRejection = async ({ rejection, env }) => {
  await fetch(env.AUDIT_URL, { method: "POST", body: JSON.stringify(rejection) });
};
```

It receives the record with the host's `env` and logger. Every host reaches it: the app itself,
under `boot()`, `createApp` and the Durable Object, for a forgotten or frozen tenant; React
Router's, with the registry the [`bounda()` Vite plugin](/guides/react-router/) hands it, or the
`registry` its `createBounda` takes; the Durable Object, with its own; the Worker, with the
`registry` [`createWorker`](/adapters/cloudflare/#the-http-api) takes, which a project from
`create-bounda` passes. A host of your own records what it refuses with `hostLogOf({ registry,
env, logger })`. A test app sends the records to its `logger`, or to the `onHostRejection` the
test passes to `createTestApp`. The refusal waits for the record, and when `onHostRejection`
throws, the request fails with that error instead, as a call does whose access record fails: a
sink that is down shows as failed requests, never as a refusal that left no trace. Like the access
log, it is never sampled, and the runtime keeps nothing of it: how long the records are kept, and
when they go, is the sink's to say. They name tenants and actors by id: [handing a
tenant back](/personal-data/handing-back-a-tenant/) and [forgetting it](/personal-data/forgetting-a-tenant/) leave them where
they went, as the access log's.
