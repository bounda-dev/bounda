---
title: Errors
description: Every error Bounda throws by its code, with what it means, what it carries and whether a reaction retries it.
---

Every error Bounda throws extends `BoundaError`, from `@bounda-dev/core`, and carries a `code` that
stays the same across versions. Branch on `code`, or on the class where it is exported. The `message`
is for people and can change.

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

**In a reaction** says what happens to a policy, a process or a scheduled command that fails with it:

- **terminal**: it becomes a [dead letter](/guides/dead-letters/) at once, with
  `errorType: "terminal"`, since it would fail the same way again;
- **retried**: it runs again by the [retry settings](/reference/configuration/runtime/#retry). When
  they run out, it becomes a dead letter with `errorType: "retriable_exhausted"`.

| Code | What happened | In a reaction |
| --- | --- | --- |
| [`CHAIN_DEPTH_EXCEEDED`](#chain_depth_exceeded) | A chain of reactions went too deep | terminal |
| [`CLAIM_LOST`](#claim_lost) | Another instance took the run over | handled by the runtime |
| [`CONCURRENCY_CONFLICT`](#concurrency_conflict) | Something changed under the write | retried |
| [`CREATION_ORDER`](#creation_order) | An event does not fit whether the aggregate exists | terminal |
| [`DEAD_LETTER_NOT_RETRIABLE`](#dead_letter_not_retriable) | The letter cannot be retried in the app as it is | an operator's answer |
| [`DEAD_LETTER_SETTLED`](#dead_letter_settled) | The letter was already retried or discarded | an operator's answer |
| [`DOMAIN_ERROR`](#domain_error) | The command was rejected | terminal |
| [`FOREIGN_REJECTION`](#foreign_rejection) | A handler let through a rejection that is not its own | terminal |
| [`FORGET_LEDGER_TIMEOUT`](#forget_ledger_timeout) | The forget ledger did not answer in time | the `cause` of others |
| [`FORGET_LEDGER_UNAVAILABLE`](#forget_ledger_unavailable) | The forget ledger did not take or give what a call needs | retried |
| [`FORGET_LEDGER_UNRECONCILED`](#forget_ledger_unreconciled) | The app does not start, or a reader hands out no personal data: the ledger could not be read | at the start |
| [`HANDLER_TIMEOUT`](#handler_timeout) | A handler ran out of time | retried |
| [`IDEMPOTENCY_KEY_CONFLICT`](#idempotency_key_conflict) | The key was used for something else | terminal |
| [`IDEMPOTENCY_KEY_TAKEN`](#idempotency_key_taken) | Two dispatches raced for one key | handled by the runtime |
| [`IDEMPOTENT_ANSWER_ERASED`](#idempotent_answer_erased) | The key's answer was erased with someone's data | terminal |
| [`INVALID_CONFIGURATION`](#invalid_configuration) | The app and its configuration, or its data, do not fit | terminal |
| [`NOT_FOUND`](#not_found) | No such command, query or row | terminal |
| [`PROCESSING_RESTRICTED`](#processing_restricted) | The person's data may not be used | terminal, until the restriction is lifted |
| [`REACTION_ABANDONED`](#reaction_abandoned) | The run was abandoned before this call | the run already failed |
| [`REACTION_FINISHED`](#reaction_finished) | The run was over before this call | the run already ended |
| [`READ_MODEL_RESTORING`](#read_model_restoring) | The read model is being brought up to date | a read's answer |
| [`READ_ONLY`](#read_only) | What was opened only to be read was asked to write | only outside the app |
| [`REBUILD_SUPERSEDED`](#rebuild_superseded) | Another rebuild took over | an operator's answer |
| [`RESTORE_UNRECONCILED`](#restore_unreconciled) | The database was restored and is not settled yet | a read's or a command's answer; waited out by a handler |
| [`SCHEDULED_CLAIM_LOST`](#scheduled_claim_lost) | Another instance took the scheduled run over | handled by the runtime |
| [`SCHEMA_AHEAD`](#schema_ahead) | Newer code wrote what this code cannot read | waited out, never given up |
| [`SEALED_ELSEWHERE`](#sealed_elsewhere) | Something other than the app wrote a sealed value where it is | retried |
| [`SNAPSHOT_FAILED`](#snapshot_failed) | A snapshot does not match its stream | only under `createTestApp` |
| [`STORAGE_SCHEMA_TOO_NEW`](#storage_schema_too_new) | The app does not start: a newer Bounda migrated the tables | at the start |
| [`TENANT_FORGOTTEN`](#tenant_forgotten) | The tenant was forgotten | the app runs none any more |
| [`TENANT_FROZEN`](#tenant_frozen) | The tenant takes no writes | waits for the freeze to be lifted |
| [`VALIDATION_FAILED`](#validation_failed) | What was given does not validate | terminal |

## Over HTTP

The status a [host](/guides/serving-requests/) answers each code with. Go by the `code`, never by the
class: an error that comes back from a [Durable Object](/adapters/cloudflare/) is a plain `Error` with
the same `code`.

| Code | Status | What the caller can do |
| --- | --- | --- |
| `VALIDATION_FAILED` | 400, with its `issues` | Correct what it sent |
| `NOT_FOUND` | 404 | Nothing: no such command, query or row |
| `DOMAIN_ERROR` | 409, with its `rejected` | What the rejection says |
| `CONCURRENCY_CONFLICT` | 409 | Send it again |
| `PROCESSING_RESTRICTED` | 409 | Nothing, until the restriction is lifted |
| `CHAIN_DEPTH_EXCEEDED` | 409 | Nothing: a chain of reactions in the app is too long |
| `TENANT_FORGOTTEN` | 410 | Nothing, for good |
| `IDEMPOTENT_ANSWER_ERASED` | 410 | Nothing: the command already ran |
| `IDEMPOTENCY_KEY_CONFLICT` | 422 | Use a key of its own |
| `TENANT_FROZEN` | 423 | Send it again once the freeze is lifted |
| `SCHEMA_AHEAD` | 503 | Send it again: an instance with the newer code takes it |
| `READ_MODEL_RESTORING`, `RESTORE_UNRECONCILED` | 503 | Send it again in a while |
| `HANDLER_TIMEOUT` | 504 | Send it again |
| Anything else, `FOREIGN_REJECTION` included | 500, its message to the log alone | Nothing |

### In the hosts Bounda brings

`createWorker`, on Cloudflare, and `failure()`, of `@bounda-dev/react-router`, answer with those
statuses but for these:

| Code | `createWorker` | `failure()` |
| --- | --- | --- |
| `IDEMPOTENCY_KEY_CONFLICT`, `IDEMPOTENT_ANSWER_ERASED` | 500, code `INTERNAL`, logged | 422 and 410, as above |
| `NOT_FOUND`, `CONCURRENCY_CONFLICT`, `CHAIN_DEPTH_EXCEEDED`, `READ_MODEL_RESTORING`, `HANDLER_TIMEOUT` | As above | Rethrown |
| Anything else | 500, code `INTERNAL`, logged | Rethrown |
| `INVALID_JSON`, a body it cannot parse | 400 | — |
| `PAYLOAD_TOO_LARGE`, a body over `maxPayloadBytes` | 413 | — |

- **`createWorker`** answers with `{ error: { code, message } }`, so a client tells two errors of one
  status apart by `error.code`. For a `DOMAIN_ERROR`, `error.rejected` is the code the handler rejected
  with. See [the Cloudflare adapter](/adapters/cloudflare/).
- **`failure()`** leaves what it rethrows to the route's `ErrorBoundary`. See [errors from the
  domain](/guides/react-router/#errors-from-the-domain).

## Running a command

### `DOMAIN_ERROR`

`DomainError`. A command handler rejected with `reject(code)`. `app.commands` throws it; a reaction
gets it as a value instead.

Carries `rejected`, the code. See [rejections](/guides/commands/).

### `FOREIGN_REJECTION`

No exported class. A command handler let through a `DomainError` it did not make with its own `reject`,
such as one rethrown from another app's command.

The command fails rather than rejects, so `app.commands` and a reaction both get this error, never the
other command's code. `cause` is that `DomainError`.

### `VALIDATION_FAILED`

`ValidationError`. One of these did not validate:

- a payload;
- a duration;
- a process's state, one a handler returned or a step loaded to hand to one;
- the `after` and `limit` of a [read of the global stream](/guides/reading-the-stream/);
- the actor given to [`as`](/concepts/ids-causation-and-correlation/#who-acts);
- what [`redact`](/personal-data/correcting/) was given: an event the store does not hold or that does
  not name the person, or a field its type does not mark `personal`.

Carries `issues`, each problem with its `path`.

### `CREATION_ORDER`

`CreationOrderError`. A command returned events that do not fit whether its aggregate exists. Nothing
is stored.

- The aggregate does not exist, and the first event is not one that exports `begin`.
- It exists, and one of the events only exports `begin`.

### `NOT_FOUND`

`NotFoundError`. An unknown command or query, or a row or a registry entry asked for that does not
exist.

### `CONCURRENCY_CONFLICT`

`ConcurrencyError`. Something changed between reading and writing:

| Where | What changed |
| --- | --- |
| A command, after `runtime.commands.concurrencyRetries` runs | Another append moved the stream to another version |
| The same, with both versions equal | A person was forgotten before the append committed, whose [personal data](/personal-data/) the command loaded or its events seal. It holds whether or not they have a new key by then |
| A port call that tells a [recipient](/personal-data/recipients/) of data, before the port is reached | The person was forgotten, restricted, lifted or redacted since it was read. `streamId` is the person's, `bounda:<personId>` |
| An [export](/personal-data/exporting/), once it has read everything | The same, while it read. Start it again and it reads them as they are then |

Carries `streamId`, `expectedVersion` and `actualVersion`.

### `IDEMPOTENCY_KEY_CONFLICT`

`IdempotencyKeyConflictError`. The dispatch's `idempotencyKey` was already used, within
`runtime.commands.idempotencyKeyLifetime`, for another command, or for the same one with another
payload, `delay` or [actor](/concepts/ids-causation-and-correlation/#who-acts). Nothing runs.

Carries `idempotencyKey`. See [idempotent commands](/guides/idempotent-commands/).

### `IDEMPOTENT_ANSWER_ERASED`

`IdempotentAnswerErasedError`. The dispatch's `idempotencyKey` names a command that ran, but whose
answer was erased with the personal data of someone it named, forgotten or redacted since. Nothing runs,
whatever the payload, until the key expires.

Carries `idempotencyKey`. See [remembered answers](/personal-data/forgetting/#remembered-answers).

### `PROCESSING_RESTRICTED`

`ProcessingRestrictedError`. Work would process data that a [restriction](/personal-data/restricting/)
covers, on no basis that opens it. Nothing is stored and nothing is recorded.

| Refused | When |
| --- | --- |
| Before the handler runs | A command that touches a person restricted as a whole: the one its payload names with `person`, or whose aggregate is the person |
| | A command whose aggregate's events hold data a restriction covers |
| | A policy, a process step or a scheduled command on such data |
| When a policy or a process calls `forget`, and again as its run commits | [What it would forget](/personal-data/restricting/#a-forget-of-your-code) is under a restriction the person asked for |
| As its events are appended | A person restricted while the command ran |
| | Events that seal a field of a restricted category |
| Instead of the answer | A dispatch whose `idempotencyKey` would replay an answer that names such a person |

**To let the work through**, name its basis: `processRestricted` on a command, `restricted` in a policy
or a process. Otherwise the runtime retries a reaction's letter with this code itself, once
`unrestrict` lifts the restriction.

Carries `personId`.

### `TENANT_FORGOTTEN`

`TenantForgottenError`. The app's tenant was [forgotten](/personal-data/forgetting-a-tenant/). Every
command, query, export and other call rejects with it, here or on any instance once it has seen the
forgetting. The app runs no reaction any more, but for the notices to the tenant's recipients.

Carries `tenant` and `forgottenAt`.

### `TENANT_FROZEN`

`TenantFrozenError`. The app's tenant is [frozen](/personal-data/freezing-a-tenant/). Every write of
it, on any instance, however long ago it last read the tenant, is refused and keeps nothing of it. Reads
go on.

The same write goes through once `unfreezeTenant` lifts the freeze. The background work waits meanwhile
rather than failing, and delivers its own then.

Carries `tenant` and `frozenAt`.

## Running a reaction

### `HANDLER_TIMEOUT`

No exported class. A handler ran out of time: a command's (`runtime.commands.timeout`), a policy's
(`runtime.policies.timeout`) or a process's (`runtime.processes.handlerTimeout`).

### `REACTION_ABANDONED`

No exported class. A command that a reaction dispatched after its run was abandoned, or that was still
running then. `cause` is why the run was abandoned.

### `REACTION_FINISHED`

No exported class. A command that a reaction dispatched, or a `forget` it called, after its run had
finished, from a timer or a promise it left behind. Dispatch and forget while the handler runs.

### `CHAIN_DEPTH_EXCEEDED`

`ChainDepthExceededError`. A chain of reactions went deeper than `runtime.policies.maxChainDepth`, by
a command or by a `forget` that a policy or a process called.

Carries `depth` and `maxDepth`.

## Starting the app

### `INVALID_CONFIGURATION`

`ConfigurationError`. The app and its configuration, its modules or its stored data do not fit. The
message says what to change, and no retry fixes it.

| Where | What it refuses |
| --- | --- |
| The configuration | An unknown key, a value it cannot read, a port with no implementation chosen: [configuration](/reference/configuration/) |
| The modules and the registry | A module missing an export, a registry [from an older version](/reference/conventions/checks/#a-registry-from-an-older-version), and the rest of what [the start refuses](/reference/conventions/checks/#at-the-start) |
| The store | Tables that a version before 0.2.0 created |
| | Opened [only to be read](/guides/opening-to-read/): no tables of Bounda, or older ones than this version reads |
| | Events this code does not account for, such as a type no module names or a retired type it cannot seal: [what a start refuses](/guides/what-a-start-refuses/) |
| | A category of personal data it recorded that the app neither declares nor [retires](/personal-data/changing-the-declaration/#retiring-a-category) |
| The forget ledger | [Below](#a-missing-or-old-forget-ledger) |
| While it runs | A read model whose fields changed so that it needs a rebuild, a query that sorts or filters by a field sealed at rest, a delayed run of a policy that is gone |
| A test | A handler that reads a port the test left out |

#### A missing or old forget ledger

An app that declares personal data needs a
[`runtime.personalData.forgetLedger`](/reference/configuration/personal-data/), over any storage but
`memory()`. `formerForgetLedgers` alone does not do. An app declares personal data when it has any of:

- a field marked `personal()` or `person()`;
- a read model that projects `PersonalDataForgotten`;
- a category in `bounda.personal-data.ts`;
- stored events of a type an earlier deploy marked so.

The start also refuses what Bounda no longer takes:

- a configuration that sets `forgetLedger.strict`: the ledger is always strict;
- a ledger, in force or among `formerForgetLedgers`, that declares `visibilityDelayMs`: every ledger
  shows each write it took to the next read;
- a ledger, of either, without `readLanded`, which every ledger now gives, so none is read by time.

### `STORAGE_SCHEMA_TOO_NEW`

`StorageSchemaTooNewError`. A newer version of Bounda has [migrated the database's Bounda
tables](/guides/releasing/#schema) past what this version knows. Thrown by `createApp`, and so by
`boot` and the CLI, and by `migrateTables` and `bounda migrate`. Nothing is written: Bounda never takes
a schema back.

Run that version or a later one, or restore a backup taken before it migrated.

Carries `scope` (`storage`, `checkpoints` or `forget-ledger`), its `version`, and `supported`, the
newest this version knows.

### `FORGET_LEDGER_UNRECONCILED`

`ForgetLedgerUnreconciledError`. The [forget ledger](/personal-data/forget-ledger/) could not be read
through. Thrown by `createApp`, and so by `boot` and the CLI: the app does not start, since a person a
restored backup brought back could be read. Starting again tries again.

A [reader](/guides/opening-to-read/) opens all the same, and what would hand out personal data throws it.

`cause` is the ledger's error.

A ledger, in force or among `formerForgetLedgers`, that the configuration cannot open or reach as it
stands fails the start with `INVALID_CONFIGURATION` instead, which no retry changes.

## Forgetting and correcting

### `FORGET_LEDGER_UNAVAILABLE`

`ForgetLedgerUnavailableError`. The [forget
ledger](/personal-data/forget-ledger/#what-the-runtime-does-with-it) did not take or give what the call
needs first. **What the call asked for was not done, and trying again is safe**, but for one case of
`redact`, [below](#a-redaction-refused).

| Thrown by | Because the ledger |
| --- | --- |
| `forget`, a policy's or process's `forget`, `bounda forget`, `restrict`, `redact`, and a port call that discloses data to a [recipient](/personal-data/recipients/) | Did not take the intention |
| `unrestrict` | Could not be read, it or a [former store](/personal-data/moving-the-ledger/), for what a lift [commits first](/personal-data/restrictions-and-restores/) |
| `forget` and `forgetTenant` | Could not be read for the [declaration accepted](/personal-data/changing-the-declaration/) since a restore |
| `applyAgain` and `forgetAgain` (`bounda forget-ledger apply`, `bounda forget --from`) | Could not be reconciled first, or did not take the record of an entry applied by hand. What was applied before is held, so apply the same list again |
| `acceptPersonalDataChanges` (`bounda personal-data changes --apply`) | Did not take what it [accepts](/personal-data/changing-the-declaration/). A write that reached the ledger after the wait ended is accepted by the next start of the same code |

The worker's lift of an announcement come due meets it as `unrestrict` does. It waits until every
store answers, spending none of its attempts.

Carries `refusal`, `null` in all of these. `cause` is the ledger's error, a `ForgetLedgerTimeoutError`
when it did not answer in time.

#### A redaction refused

`redact` throws it with `refusal` set, to why the redaction was refused, when its transaction refused
it after the ledger took its intention, and the ledger, offered the withdrawal a few times, did not take
it:

- nothing was redacted, and the redaction stays refused while the database stands;
- a reconciliation after a restore, from a backup taken before the refusal, may apply it;
- calling `redact` again does not withdraw it.

A Durable Object's refusal carries `refusal` back to its caller, whatever host that is.

### `FORGET_LEDGER_TIMEOUT`

`ForgetLedgerTimeoutError`. A call to the forget ledger did not settle within
`runtime.personalData.forgetLedger.timeout`. It is the `cause` of `FORGET_LEDGER_UNAVAILABLE` and
`FORGET_LEDGER_UNRECONCILED`. The call may still land after it.

Carries `operation` and `timeoutMs`.

## Reading

The first two are transient: nothing read is handed out, and the same call succeeds later.

### `RESTORE_UNRECONCILED`

`RestoreUnreconciledError`. In an app with a forget ledger, a query, an export, or a read of the dead
letters or of the subscribers' failures found the database [restored from an earlier
copy](/guides/after-a-restore/#reads-after-a-restore), or ran before the ledger was reconciled with one.

A command, or a retry of a dead letter, that concerns a person has the ledger reconciled itself and
goes on, so it fails with this only while the ledger cannot be read, before its handler ran.
Policies, processes and scheduled commands [wait instead](/guides/after-a-restore/#commands-and-pending-work),
spending no attempt.

A read succeeds once the ledger is reconciled and the read models projected what it committed again;
a command, once the ledger is reconciled.
`cause` is the ledger's error, when it could not be read.

A [reader](/guides/opening-to-read/), and so a CLI command that only looks, does not reconcile. It fails
with this on a copy the app has not started on yet, and when a process stopped halfway through a
forgetting, until the app reconciles: as it starts, or within
[`reconcileEvery`](/reference/configuration/personal-data/#forgetledgerreconcileevery) while it runs.

### `READ_MODEL_RESTORING`

`ReadModelRestoringError`. A query or an export of a read model that is not up to date yet. It
succeeds once the read model caught up or was rebuilt.

| The read model | Why it waits |
| --- | --- |
| Has a [database of its own](/guides/after-a-restore/#read-models-in-another-database), restored from another moment than the stream | It stands behind where it was, or is projected again from the start |
| Is rebuilt for a [redaction](/personal-data/correcting/) | The redaction's scrub settled while this code was not serving it |
| Is rebuilt for a [field marked later](/personal-data/marking-later/) | The backfill sealed for good what it held of persons forgotten before, and one slice of the rebuild did not finish it, or its table went back to a copy filled before that, found once the read was done. Or someone was forgotten while it [held copies](/personal-data/marking-later/#what-a-read-model-copied-before) of what the events gave before the mark |
| Is rebuilt for a [column marked later](/personal-data/read-models/#a-column-marked-later) | Values from before the mark do not say whom they were copied from, and may show someone forgotten |
| Is rebuilt for rows [from before 0.9.0](/personal-data/read-models/#rows-from-before-090) | They do not say whom a value was copied from, and may show someone forgotten |
| Changed while it was read, in an app with a forget ledger | The instance found its own database behind or emptied; or any instance projected it on from behind; or another table took the place of its own, a rebuild's or one emptied to be projected again. The read may have read one gone |

Carries `readModel`.

### `READ_ONLY`

`ReadOnlyError`. A store [opened only to be read](/guides/opening-to-read/) was asked to write, and wrote
nothing. A reader offers nothing that writes, so you meet it only on an adapter's `readOnly()` that you
use yourself. Start the app to write.

## Releasing

### `SCHEMA_AHEAD`

Newer code wrote something this code cannot read. **Deploy the newer code on every instance: roll
forward, never back.** Four classes say what it was:

| Class | What this code met | Carries |
| --- | --- | --- |
| `SchemaAheadError` | An event in a later schema version than it reads, or of a type it has no module for, written after the app started ([what the runtime checks](/guides/changing-events/#what-the-runtime-checks)). Or a process's state past the version its [`state.upcast.ts`](/guides/stored-state/#a-processs-state) reaches | `eventId`, `aggregateType`, `aggregateId`, `type`, `position`, `schemaVersion`; `known`, the version it reads, `null` with no module for the type; `redaction`, `null` except when [a tenant is frozen](#when-a-tenant-is-frozen) |
| `CategoryAheadError` | A category of personal data it does not declare: a forget would take keys newer code gave in it ([changing a category](/personal-data/changing-the-declaration/#changing-a-category)), or a lift would first commit a change of restrictions that names it ([restrictions and restores](/personal-data/restrictions-and-restores/)) | `category` |
| `CommandAheadError` | A scheduled command, or its dead letter, in a later schema version, or under a name it does not declare that the store records for one of its commands, or recorded after the app started | `command`, `schemaVersion`; `known`, `null` with no command of that name |
| `ForgetLedgerEntryAheadError` | An entry of the forget ledger with a field it does not know, such as a kind of entry a later version adds, or a change of restrictions of a type it does not know | `eventId`, `null` for one given to `forgetAgain` without it; `field`, `restriction.type` for such a change; `type`, that change's, `null` otherwise |

**What each piece of work does when it meets one**:

| Work | What it does |
| --- | --- |
| A command, a forget of a person as a whole, a tenant's forget | Fails with it |
| A policy, a process, a scheduled command, a deadline, a delayed policy | Tries again every `dispatcher.backoff.baseDelay`, spending none of its attempts. It never becomes a dead letter for it |
| The retention, the ledger's reconciliation | Hold and try again later, spending none either |
| A projection or another subscriber | Stops before the event |
| A rebuild | Stops. The next call resumes it, once the newer code runs |
| An export | Stops whole |
| `deadLetters.retry` | Rejects and leaves the letter `failed`: with a `CommandAheadError` for a scheduled command, with a `SchemaAheadError` when a step its process drains meets the event, keeping the steps drained before it |

**For an entry of the ledger** the reconciliation leaves it for newer code, applies the rest and counts
it in `waiting`. Until then these reject: `freezeTenant`; `applyAgain` and `forgetAgain`, before
applying any entry; and a lift of the person's restrictions, asked or announced, while the ledger holds
such an entry of them.

#### When a tenant is frozen

`freezeTenant` also rejects with a `SchemaAheadError` while the forget ledger holds a redaction that
names an event's fields in a later schema version ([across
releases](/personal-data/how-a-correction-works/#redactions-across-releases)). `redaction` is then its id. This
code leaves the redaction for the newer code to apply.

## A database written to by something else

### `SEALED_ELSEWHERE`

`SealedElsewhereError`. A sealed value does not open where the database holds it: it was [sealed for
another record, field or person](/personal-data/keys/#a-value-opens-only-where-it-was-sealed), or
altered since. Bounda never leaves one so. Something else wrote to the database, or Bounda 0.7 or
earlier sealed the value. Nothing of the record is handed out.

Carries `record`, the record that holds it, and `field`.

**Put the record back from a backup.** It reads again as soon as it is as it was. For a read model,
[rebuild it](/guides/rebuilding/). For a dead letter, [discard it](/guides/dead-letters/) by its id.
Neither brings back a value that Bounda 0.7 or earlier sealed.

**What each piece of work does when it meets one**:

| Work | What it does |
| --- | --- |
| A command whose aggregate's stream holds it, a redaction of that event, a query, an export | Rejects with it |
| A projection or another subscriber | Stops before an event of a type it handles, as it does before any it fails on, and passes any other |
| A [rebuild](/guides/rebuilding/) | Rejects with it at an event of a type the read model projects, and passes any other |
| What a redaction leaves to do | Goes on past it and logs it. It ends with a rebuild, though: while that rebuild rejects, the personal fields of whoever was redacted read `null` in the read model |
| A policy, a process, a scheduled command | Fails with it: tried again, then a dead letter |
| `deadLetters.list` and `get`, `subscriberFailures.list` and `get` | Reject, naming the letter or the failure |
| `deadLetters.retry` | Rejects and leaves the letter `failed`, when it is in the payload of its command |
| `deadLetters.discard` | Discards the letter, and hands out what does not open as `null` |
| A load from a snapshot | Ignores the snapshot and folds the stream from the start |
| The start of an app, and what seals data stored before its marks | Leave it as it is, log it and go on with the rest |
| A forgetting | Goes on: whatever a person's keys sealed goes with them, wherever it was copied |
| A [reseal](/personal-data/rotating-keys/#recovering-from-a-full-compromise) | Waits at the record and logs it |

## Operating

Answers to an operator, from `app.deadLetters`, `bounda dead-letters` and `bounda rebuild`, not failures
of a handler.

### `DEAD_LETTER_SETTLED`

`DeadLetterSettledError`. The dead letter was retried or discarded after another retry or discard had
settled it.

### `DEAD_LETTER_NOT_RETRIABLE`

`DeadLetterNotRetriableError`. The dead letter cannot be retried in the app as it is now. It stays
`failed`. One of:

- its handler is gone, or no longer handles the event;
- its process failed on another step first;
- the person whose data its scheduled command holds was forgotten since.

### `REBUILD_SUPERSEDED`

`RebuildSupersededError`. Another rebuild of the same read model took over. This one stopped without
writing.

Carries `readModel`.

## Handled by the runtime

You meet these in a log, if at all.

### `CLAIM_LOST`

`ClaimLostError`. A reaction's inbox claim expired and another instance took it over. The attempt
writes nothing: the other instance's run is the one that counts.

### `SCHEDULED_CLAIM_LOST`

`ScheduledClaimLostError`. The same for a scheduled command, a delayed policy run or a deadline. Or the
command was cancelled.

### `IDEMPOTENCY_KEY_TAKEN`

`IdempotencyKeyTakenError`. Of two dispatches racing for one `idempotencyKey`, the one that lost. What
it stored rolls back, and it answers what the key holds.

### `SNAPSHOT_FAILED`

`SnapshotError`, thrown only in an app from `createTestApp`, by the command that loaded the
[snapshot](/concepts/long-streams/#snapshots) or by `runUntilIdle()`. The snapshot does not stand for
its stream: the state folded from it differs from the one folded from the first event, or the state
cannot be serialized.

Any other app logs it, drops the snapshot and folds the stream from the start.
