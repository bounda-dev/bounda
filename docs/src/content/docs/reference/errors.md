---
title: Errors
description: Every error Bounda throws, its stable code, who sees it and whether a reaction retries it.
sidebar:
  order: 3
---

Every error Bounda throws extends `BoundaError`, exported from `@bounda-dev/core`, and carries a
`code` that stays the same across versions. Branch on `code`, or on the class where it is
exported; the `message` is for people and can change.

```ts
import { BoundaError } from "@bounda-dev/core";

try {
  await app.commands.placeOrder(payload);
} catch (error) {
  if (error instanceof BoundaError && error.code === "VALIDATION_FAILED") {
    // show the issues
  }
  throw error;
}
```

## Codes

**Terminal** means a policy, process or scheduled command that fails with it becomes a dead letter
at once, with `errorType: "terminal"`, since it would fail the same way again. Anything else is
retried by the [retry settings](/reference/configuration/#retry) and, when they run out, becomes a
dead letter with `errorType: "retriable_exhausted"`.

- **`DOMAIN_ERROR`** (`DomainError`; terminal). A command handler rejected with `reject(code)`.
  `rejected` holds the code. `app.commands` throws it; a reaction gets it as a value instead.
- **`FOREIGN_REJECTION`** (no exported class; terminal). A command handler let through a
  `DomainError` it did not make with its own `reject`, such as one rethrown from another app's
  command. The command fails rather than rejects, so `app.commands` and a reaction both get this
  error, never the other command's code. `cause` is that `DomainError`.
- **`VALIDATION_FAILED`** (`ValidationError`; terminal). A payload, a duration, a process state
  a handler returned or a step loaded to hand to one, the `after` and `limit` of a
  [read of the global stream](/guides/reading-the-stream/), the actor given to
  [`as`](/concepts/ids-causation-and-correlation/#who-acts), or what
  [`redact`](/guides/personal-data/#correcting-a-persons-data) was given, an event the store does
  not hold, that does not name the person, or a field its type does not mark `personal`, did not
  validate. `issues` lists each problem with its `path`.
- **`CONCURRENCY_CONFLICT`** (`ConcurrencyError`; retried). An append found the stream at another
  version, or, with both versions equal, a person whose [personal data](/guides/personal-data/)
  the command loaded, or whose fields its events seal, was forgotten before the append committed,
  whether or not they hold a new key by then; after `runtime.commands.concurrencyRetries` runs of
  the command. Also a call to a port that tells a [recipient](/guides/personal-data/#recipients)
  of data whose person was forgotten, restricted, lifted or redacted since it was read, before the
  port is reached, its `streamId` the person's stream `bounda:<personId>`; and an
  [export](/guides/personal-data/#exporting-a-persons-data) of a person forgotten, restricted,
  lifted or redacted while it read, once it has read everything, which an export started again
  reads as they are then. `streamId`, `expectedVersion`, `actualVersion`.
- **`TENANT_FORGOTTEN`** (`TenantForgottenError`). The app's tenant was
  [forgotten](/guides/personal-data/#forgetting-a-tenant): every command, query, export and other
  call of its app rejects with it, here or on any instance once it has seen the forgetting, and the
  app runs no reaction any more, but the notices to the tenant's recipients. `tenant`,
  `forgottenAt`.
- **`TENANT_FROZEN`** (`TenantFrozenError`). The app's tenant is
  [frozen](/guides/personal-data/#freezing-a-tenant): every write of it, on any instance, however
  long ago it last read the tenant, is refused and keeps nothing of it, until `unfreezeTenant`;
  reads go on. The same write goes through once the freeze is lifted; the background work waits
  meanwhile rather than failing, and delivers its own then. `tenant`, `frozenAt`.
- **`HANDLER_TIMEOUT`** (no exported class; retried). A command, policy or process handler ran out
  of time (`runtime.commands.timeout`, `runtime.policies.timeout`,
  `runtime.processes.handlerTimeout`).
- **`REACTION_ABANDONED`** (no exported class; the run already failed). A command a reaction
  dispatched after its run was abandoned, or that was still running then. `cause` is why the run was
  abandoned.
- **`REACTION_FINISHED`** (no exported class; the run already ended). A command a reaction
  dispatched, or a `forget` it called, after its run had finished, from a timer or a promise it
  left behind. Dispatch and forget while the handler runs.
- **`CHAIN_DEPTH_EXCEEDED`** (`ChainDepthExceededError`; terminal). A chain of reactions went deeper
  than `runtime.policies.maxChainDepth`, by a command or by a `forget` a policy or process called.
  `depth`, `maxDepth`.
- **`IDEMPOTENCY_KEY_CONFLICT`** (`IdempotencyKeyConflictError`; terminal). A dispatch's
  `idempotencyKey` was already used, within `runtime.commands.idempotencyKeyLifetime`, for
  another command or for the same command with another payload or `delay`. Nothing runs.
  `idempotencyKey`.
  See [idempotent commands](/guides/idempotent-commands/).
- **`IDEMPOTENT_ANSWER_ERASED`** (`IdempotentAnswerErasedError`; terminal). A dispatch's
  `idempotencyKey` names a command that ran, but whose answer was erased with the personal data of
  someone it named, forgotten or redacted since. Nothing runs, whatever the payload, until the key
  expires. `idempotencyKey`. See
  [remembered answers](/guides/personal-data/#remembered-answers).
- **`PROCESSING_RESTRICTED`** (`ProcessingRestrictedError`; terminal). Work would process data a
  [restriction](/guides/personal-data/#restricting-processing) covers, on no basis that opens it:
  a command that touches a person restricted as a whole, the one its payload names with `person`
  or whose aggregate is the person, or whose aggregate's events hold data a restriction covers,
  refused before its handler runs; one restricted while it ran, or whose events seal a field of a
  restricted category, refused as its events are appended; a dispatch whose `idempotencyKey` would
  replay an answer that names such a person; a policy, process step or scheduled command on such
  data, before its handler runs. Nothing is stored and nothing is recorded.
  `personId`. A reaction's letter with this code is retried by the runtime once `unrestrict` lifts
  the restriction; `processRestricted`, or `restricted` in a policy or process, names the basis that
  lets the work through.
- **`CREATION_ORDER`** (`CreationOrderError`; terminal). A command returned events that do not fit
  whether its aggregate exists: the first event is not one that exports `begin`, or an event that
  only exports `begin` goes on an aggregate that exists. Nothing is stored.
- **`NOT_FOUND`** (`NotFoundError`; terminal). An unknown command or query, or a requested row or
  registry entry that does not exist.
- **`INVALID_CONFIGURATION`** (`ConfigurationError`; terminal). `bounda.config.ts` or the registry
  is malformed: an unknown key, a port with no implementation chosen, a module missing an export.
  Thrown at boot, or when a handler reads a port a test left out. Also thrown at start by a
  database whose Bounda tables a version before 0.2.0 created; by a store holding events this code
  does not account for, a type no module names or a retired type it cannot seal among them ([what a
  start refuses](/guides/changing-events/#what-a-start-refuses)), or that recorded a personal-data
  category the app neither declares nor [retires](/guides/personal-data/#retiring-a-category); by
  an app that declares personal data, a field marked `personal()` or `person()`, a read model that
  projects `PersonalDataForgotten` or a category in `bounda.personal-data.ts`, or whose store holds
  events of types an earlier deploy marked so, without
  [`runtime.personalData.forgetLedger`](/reference/configuration/#personal-data), over any storage
  but `memory()`, or with `formerForgetLedgers` alone; by a configuration that still sets
  `forgetLedger.strict`, which is gone: the ledger is always strict; and by a forget ledger, in
  force or among `formerForgetLedgers`, that still declares `visibilityDelayMs`, which is gone too:
  every forget ledger shows each write it took to the next read; and by one without `readLanded`,
  which every forget ledger now gives, so none is read by time.
- **`FORGET_LEDGER_UNAVAILABLE`** (`ForgetLedgerUnavailableError`, with `refusal`; a call's
  answer). Thrown by `forget`, `restrict`, `redact`, a port call that discloses data
  to a [recipient](/guides/personal-data/#recipients), `bounda forget` and a policy's or process's
  `forget` when the [forget ledger](/guides/personal-data/#what-the-runtime-does-with-it) did not
  take its intention: nothing was changed, so trying again is safe, and `refusal` is `null`. Thrown
  too by `unrestrict` when the ledger, or a [former store](/guides/personal-data/#moving-the-ledger),
  could not be read for what it [commits first](/guides/personal-data/#restrictions-and-restores):
  nothing was changed, and `refusal` is `null`. The worker's lift of an announcement come due meets
  it the same way and waits, spending none of its attempts, until every store answers.
  Thrown too by `forget` and `forgetTenant` while the ledger could not be read for the [personal data
  declaration accepted](/guides/personal-data/#changing-the-declaration) since a restore: nothing was
  forgotten, and trying again is safe.
  Thrown too by `applyAgain` and `forgetAgain` (`bounda forget-ledger apply`, `bounda forget
  --from`) when the ledger could not be reconciled first or did not take the record of an entry
  applied again by hand, with a message that says so: what was applied before is held, so applying
  the same list again is safe. Thrown too by `acceptPersonalDataChanges` (`bounda personal-data
  changes --apply`) when the ledger did not take what it [accepts](/guides/personal-data/#changing-the-declaration):
  nothing was accepted, and trying again is safe. A write that reached the ledger after the wait for
  it ended is accepted by the next start of the same code. Thrown too by `redact`, with `refusal` set to why the redaction was
  refused, when its transaction refused it after the ledger took its intention and the ledger, offered
  it a few times, did not take its withdrawal: nothing was redacted, and the redaction stays refused
  while the database stands, but a reconciliation after a restore from a backup taken before the
  refusal may apply it, and calling `redact` again does not withdraw it. A Durable Object's refusal
  carries `refusal` back to its caller, React Router's `bounda` context included. `cause` is the
  ledger's error, a `ForgetLedgerTimeoutError` when it did not answer in time.
- **`FORGET_LEDGER_TIMEOUT`** (`ForgetLedgerTimeoutError`, with `operation` and `timeoutMs`). A call
  to the forget ledger did not settle within `runtime.personalData.forgetLedger.timeout`: the
  `cause` of `FORGET_LEDGER_UNAVAILABLE` and `FORGET_LEDGER_UNRECONCILED`. The call may still land
  after it.
- **`FORGET_LEDGER_UNRECONCILED`** (`ForgetLedgerUnreconciledError`; a start's answer). Thrown
  by `createApp`, and so by `boot` and the CLI, when the
  [forget ledger](/guides/personal-data/#the-forget-ledger) could not be read through: the app does
  not start, since a person a restored backup brought back could be read. `cause` is the ledger's
  error. Starting again tries again. A ledger, in force or among `formerForgetLedgers`, the
  configuration cannot open or reach as it stands fails the start with `INVALID_CONFIGURATION`
  instead, which no retry changes.
- **`RESTORE_UNRECONCILED`** (`RestoreUnreconciledError`; a read's answer). Thrown, in an app with a
  forget ledger, by a query, an export or a read of the dead letters or the subscribers' failures
  that found the database
  [restored from an earlier copy](/guides/backups/#reads-after-a-restore), or that ran before the
  forget ledger was reconciled with one: nothing it read is handed out. `cause` is the ledger's
  error when it could not be read. Transient: the same read succeeds once the ledger is reconciled
  and the read models projected what it committed again.
- **`READ_MODEL_RESTORING`** (`ReadModelRestoringError`, with `readModel`; a read's answer). Thrown
  by a query or export of a read model whose
  [database of its own](/guides/backups/#read-models-in-another-database) was restored from
  another moment than the stream: it stands behind where it was, or is projected again from the
  start. Or of one rebuilt for a [redaction](/guides/personal-data/#correcting-a-persons-data)
  whose scrub settled while its code was not serving it, or for what the backfill sealed for good
  of persons forgotten before a [field was marked](/guides/personal-data/#marking-a-field-later),
  which one slice of the rebuild did not finish, or whose table went back to a copy filled before
  such a seal, found once the read was done. Or, in an app with a forget ledger, of one whose
  database of its own the instance found behind or emptied while it was read, or that any instance
  projected on from behind meanwhile, or whose table another took the place of meanwhile, a
  rebuild's or one emptied to be projected again, since the read may have read one gone. Nothing
  read from it is handed out. Transient: the same read succeeds once it caught up or was rebuilt.
- **`STORAGE_SCHEMA_TOO_NEW`** (`StorageSchemaTooNewError`; a start's answer). Thrown by
  `createApp`, and so by `boot` and the CLI, and by `migrateTables` and `bounda migrate`, when a newer version of Bounda has
  [migrated the database's Bounda tables](/guides/deployment/#schema) past what this version
  knows: `scope` (`storage`, `checkpoints` or `forget-ledger`), its `version`, and `supported`,
  the newest this version knows. The app does not start and nothing is written: Bounda never takes
  a schema back. Run that version or a later one, or restore a backup taken before it migrated.
- **`SCHEMA_AHEAD`** (`SchemaAheadError`, `CategoryAheadError`, `CommandAheadError`,
  `ForgetLedgerEntryAheadError`; waited out, never given up). A read met an event newer code wrote after the app started, in a schema version
  past the one this code reads or of a type it has no module for
  ([what the runtime checks](/guides/changing-events/#what-the-runtime-checks)), or a process's
  lifecycle event whose state is in a version past the one its
  [`state.upcast.ts`](/guides/changing-events/#a-processs-state) reaches: `SchemaAheadError`,
  with `eventId`, `aggregateType`, `aggregateId`, `type`, `position`, `schemaVersion`, and `known`,
  the version this code reads, `null` when it has no module for the type; `freezeTenant` rejects
  with it too while the forget ledger holds a redaction that names an event's fields in such a
  version ([across releases](/guides/personal-data/#redactions-across-releases)), `redaction` its
  id, `null` otherwise, which this code leaves for newer code to apply. Or a forget would take keys
  newer code gave in a personal-data category this code does not declare
  ([changing a category](/guides/personal-data/#changing-a-category)), or a lift would first commit
  a change of restrictions the forget ledger holds that names such a category
  ([restrictions and restores](/guides/personal-data/#restrictions-and-restores)):
  `CategoryAheadError`, with `category`. Or a scheduled command, or its dead letter, is one newer code scheduled, in a schema
  version past the one this code reads, or under a name this code does not declare that the store
  records for one of its commands, or recorded after the app started: `CommandAheadError`, with
  `command`, `schemaVersion` and `known`, `null` when this code has no command of that name;
  `deadLetters.retry` rejects with it and leaves the letter `failed`. Or a forget ledger's entry
  holds a field this code does not know, as a kind of entry a later version adds, or a change of
  restrictions of a type it does not know: `ForgetLedgerEntryAheadError`, with `eventId`, the
  entry's, `null` for one given to `forgetAgain` without it, `field`, `restriction.type` for such a
  change, and `type`, that change's type, `null` otherwise; the reconciliation leaves the entry for
  newer code, applies the rest and counts it in `waiting`, and `freezeTenant` rejects with it while
  it waits, as `applyAgain` and `forgetAgain` do before applying any entry, and a lift of the
  person's restrictions, asked or announced, while the ledger holds such an entry of them. A
  command, a forget of a person as a whole or a tenant's forget fails with it; a policy, process, scheduled command,
  deadline or delayed policy tries again every `dispatcher.backoff.baseDelay`, spending none of its
  attempts, and never becomes a dead letter for it; the retention and the forget ledger's
  reconciliation hold and try again later, spending none either; a projection or other subscriber
  stops before the event; a rebuild or an export stops whole. Deploy the newer code on every
  instance: roll forward, never back.
- **`CLAIM_LOST`** (`ClaimLostError`; handled by the runtime). A reaction's inbox claim expired and
  another instance took it over. The attempt writes nothing; the other instance's run is the one
  that counts.
- **`SCHEDULED_CLAIM_LOST`** (`ScheduledClaimLostError`; handled by the runtime). The same for a
  scheduled command, a delayed policy run or a deadline, or the command was cancelled.
- **`IDEMPOTENCY_KEY_TAKEN`** (`IdempotencyKeyTakenError`; handled by the runtime). Of two
  dispatches racing for one `idempotencyKey`, the one that lost: what it stored rolls back, and it
  answers what the key holds.
- **`DEAD_LETTER_SETTLED`** (`DeadLetterSettledError`; an operator's answer). A dead letter was
  retried or discarded after another retry or discard had settled it.
- **`DEAD_LETTER_NOT_RETRIABLE`** (`DeadLetterNotRetriableError`; an operator's answer). A dead
  letter cannot be retried in the app as it is now: its handler is gone or no longer handles the
  event, its process failed on another step first, or the person whose data its scheduled command
  holds was forgotten since. The letter stays `failed`.
- **`REBUILD_SUPERSEDED`** (`RebuildSupersededError`; an operator's answer). Another rebuild of the
  same read model took over; this one stopped without writing. `readModel`.
- **`SNAPSHOT_FAILED`** (`SnapshotError`; only in an app from `createTestApp`). A
  [snapshot](/concepts/long-streams/#snapshots) did not stand for its stream: the state folded from
  it differs from the one folded from the first event, or the state cannot be serialized. Thrown by
  the command that loaded it or by `runUntilIdle()`. Any other app logs it, drops the snapshot and
  folds the stream from the start.

The last three are answers to an operator, from `app.deadLetters`, `bounda dead-letters` and
`bounda rebuild`, not failures of a handler.

## Over HTTP

The hosts map the codes a client can cause to a status:

| Code | `createWorker` (Cloudflare) | `failure()` (React Router) |
| --- | --- | --- |
| `VALIDATION_FAILED` | 400, with `issues` | 400, with `issues` |
| `DOMAIN_ERROR` | 409, with `rejected` | 409, with `rejected` |
| `PROCESSING_RESTRICTED` | 409 | 409 |
| `TENANT_FORGOTTEN` | 410 | 410 |
| `TENANT_FROZEN` | 423 | 423 |
| `READ_MODEL_RESTORING` | 503 | rethrown |
| `RESTORE_UNRECONCILED` | 503 | rethrown |
| `SCHEMA_AHEAD` | 503 | 503 |
| `IDEMPOTENCY_KEY_CONFLICT` | 500, code `INTERNAL`, logged | 422 |
| `IDEMPOTENT_ANSWER_ERASED` | 500, code `INTERNAL`, logged | 410 |
| `CONCURRENCY_CONFLICT` | 409 | rethrown |
| `CHAIN_DEPTH_EXCEEDED` | 409 | rethrown |
| `FOREIGN_REJECTION` | 500, code `INTERNAL`, logged | rethrown |
| `NOT_FOUND` | 404 | rethrown |
| `PAYLOAD_TOO_LARGE` | 413, a body over `maxPayloadBytes` | — |
| `HANDLER_TIMEOUT` | 504 | rethrown |
| anything else | 500, code `INTERNAL`, logged | rethrown, for the route's `ErrorBoundary` |

`createWorker` answers with `{ error: { code, message } }`, and 400 with `INVALID_JSON` for a
body it cannot parse. `failure()` goes by the code too, so it answers the same whether the app runs
in the process or in a Durable Object, whose refusals arrive as plain errors. See
[errors from the domain](/guides/react-router/#errors-from-the-domain) and
[the Cloudflare adapter](/adapters/cloudflare/).
