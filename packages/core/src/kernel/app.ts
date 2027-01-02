import { type Adapter, isAdapter, type Storage } from "../adapter/adapter.ts";
import type { CheckpointStore } from "../adapter/storage/checkpoint-store.ts";
import type { ForgetLedgerEntry } from "../adapter/storage/forget-ledger.ts";
import { checkConfigNames } from "../config/names.ts";
import { resolveConfig } from "../config/schema.ts";
import type { Config, ResolvedConfig, RuntimeRole, TenantLaws } from "../config/types.ts";
import { type Clock, systemClock } from "../contracts/clock.ts";
import type { CommandRejection, DispatchResult, StoredDispatch } from "../contracts/command.ts";
import {
  ConfigurationError,
  ForgetLedgerUnavailableError,
  TenantForgottenError,
} from "../contracts/errors.ts";
import type { StoredEvent } from "../contracts/event.ts";
import { type IdGenerator, uuidV7IdGenerator } from "../contracts/ids.ts";
import { type Logger, silentLogger } from "../contracts/logger.ts";
import type { OnHostRejection, OnPersonalDataAccess } from "../modules/audit.ts";
import type {
  ForgetOptions,
  RestrictOptions,
  UnrestrictOptions,
} from "../modules/personal-data.ts";
import type { PersonRecipient } from "../modules/recipient.ts";
import type { RedactOptions } from "../modules/redaction.ts";
import type { CommandsFacade, QueriesFacade, Registry } from "../modules/registry.ts";
import { validateRegistry } from "../modules/validate.ts";
import type { AppEnv, AppRegistry, EnvSection } from "../register/index.ts";
import { buildAggregates, everyAggregate } from "./aggregate/build-aggregates.ts";
import { checkStoredCommands } from "./aggregate/command-lineage.ts";
import { failureUnderCurrentName, type LetterNames } from "./aggregate/lineage.ts";
import { createAggregateLoader } from "./aggregate/load-aggregate.ts";
import type { AggregatesRuntime } from "./aggregate/runtime.ts";
import { recordLineages, storedLineageOf } from "./aggregate/stored-lineage.ts";
import { checkStoredTypes } from "./aggregate/stored-types.ts";
import { withReadGuard } from "./aggregate/upcasting.ts";
import { createAppliedAgain } from "./app/applied-again.ts";
import { createBackfill, takeBackfillLease } from "./app/backfill.ts";
import { createClient } from "./app/client.ts";
import { createCommands } from "./app/commands.ts";
import { createDeadLetterHandling } from "./app/dead-letters.ts";
import { createDeclarationToRead } from "./app/declaration-to-read.ts";
import { checkDeclaredPersonalData } from "./app/declared-personal-data.ts";
import { createDueTimes } from "./app/due.ts";
import { createExports } from "./app/exports.ts";
import {
  formerLedgersOf,
  openLedgerInForce,
  restoreMarksOf,
  unreadCategoriesAtStart,
} from "./app/forget-ledgers.ts";
import { createForgettingRecord } from "./app/forgetting-record.ts";
import { createForgettingSettlement } from "./app/forgetting-settlement.ts";
import { createKeyCopies } from "./app/key-copies.ts";
import { createLag } from "./app/lag.ts";
import { createLedgerReconciliation } from "./app/ledger-reconciliation.ts";
import { createLifecycle } from "./app/lifecycle.ts";
import { createPasses } from "./app/passes.ts";
import { createReactions } from "./app/reactions.ts";
import { readOnlyConfig } from "./app/read-only.ts";
import {
  createPendingWriters,
  createRecipientDeclarations,
  type RecipientDeclarations,
} from "./app/recipient-declarations.ts";
import { createRedactions } from "./app/redactions.ts";
import { createRekeying } from "./app/rekeying.ts";
import { createReproductions } from "./app/reproductions.ts";
import { createRestoreLookout } from "./app/restore-lookout.ts";
import {
  createRestoreSettlement,
  type ReadCheck,
  type RestoreSettlement,
  type RestoreVouch,
} from "./app/restore-settlement.ts";
import { createRestoredCopy } from "./app/restored-copy.ts";
import { createRetention } from "./app/retention.ts";
import { reconcileAtStart } from "./app/start-reconciliation.ts";
import { subscribersOf } from "./app/subscribers.ts";
import { createTenantLiveness } from "./app/tenant-liveness.ts";
import { createTenantOperations } from "./app/tenant-operations.ts";
import { createThaw } from "./app/thaw.ts";
import { createUnprojected } from "./app/unprojected.ts";
import { watchedApp } from "./app/witnessed.ts";
import { createStoredCommands } from "./command/stored-commands.ts";
import { bindUnkeyed, checkOwner } from "./database-owner.ts";
import type { DeadLetters } from "./dead-letters/dead-letters.ts";
import { createRestrictedRetries } from "./dead-letters/restricted.ts";
import {
  createDispatcher,
  type DispatcherLag,
  type SubscriberLag,
  type UnreadableSubscriberLag,
} from "./dispatch/dispatcher.ts";
import { createSubscriberFailureRetention } from "./dispatch/failure-retention.ts";
import { createLastFailures } from "./dispatch/last-failures.ts";
import { alignReactiveCheckpoints } from "./dispatch/reactive-checkpoints.ts";
import type { SubscriberFailures } from "./dispatch/subscriber-failures.ts";
import { appStorage } from "./events/app-event-store.ts";
import { createGlobalStream, type GlobalStream } from "./events/global-stream.ts";
import { withEventGuard } from "./events/guarded-storage.ts";
import {
  type StreamNames,
  streamNamesOf,
  withLineage,
  withStreamNames,
} from "./events/stream-lineage.ts";
import { forgottenApp } from "./forgotten-app.ts";
import { createHostLog } from "./host-log.ts";
import { lawsOf } from "./laws/declared.ts";
import {
  createDeclarationAcceptance,
  type DeclarationAcceptance,
  type PersonalDataChange,
} from "./personal-data/accepted-declaration.ts";
import { createAccessLog } from "./personal-data/access.ts";
import type { AppliedAgain, ApplyAgainOptions } from "./personal-data/applied-again.ts";
import { walkAgain } from "./personal-data/backfill.ts";
import { openDatabaseKey } from "./personal-data/blind-index.ts";
import { buildPersonalCategories } from "./personal-data/categories.ts";
import {
  type PersonalDataChangesPreview,
  previewChanges,
} from "./personal-data/changes-preview.ts";
import { checkClassification } from "./personal-data/classification.ts";
import { logClearFields } from "./personal-data/clear-fields.ts";
import { createCommittedCopies } from "./personal-data/committed-copies.ts";
import { openEncryptedFiles } from "./personal-data/encrypted-files.ts";
import { createEndedTold } from "./personal-data/ended-told.ts";
import { withPersonalData } from "./personal-data/event-store.ts";
import type { ExportPersonalData, StreamPersonalData } from "./personal-data/export.ts";
import { createFileEncryptions } from "./personal-data/file-encryption.ts";
import type { ForgetLedgerSource } from "./personal-data/forget-ledger.ts";
import type {
  ForgetTenantOptions,
  TenantForgottenResult,
} from "./personal-data/forgotten-tenant.ts";
import { createForgetIntentions } from "./personal-data/intention.ts";
import { keySourcesOf, openKeyHierarchy } from "./personal-data/key-hierarchy.ts";
import { buildKeyWrapper } from "./personal-data/key-wrapper.ts";
import { indexKeysInMemory } from "./personal-data/keys-to-read.ts";
import { keepRestoreFound } from "./personal-data/landing.ts";
import {
  declaresPersonalData,
  RECORDED_PERSONAL_DATA,
  withForgetLedgerInForce,
} from "./personal-data/ledger-in-force.ts";
import { marksPersonalData, marksPersonalFields } from "./personal-data/marks.ts";
import { createNewKeys } from "./personal-data/new-keys.ts";
import { createValuePlacing, type ValuePlacing } from "./personal-data/placing.ts";
import type { ForgetAgainEntry } from "./personal-data/reconciliation.ts";
import { withoutWithdrawalIds } from "./personal-data/redaction-withdrawal.ts";
import { walkFingerprint } from "./personal-data/resealing.ts";
import { restrictedPersonsHosts } from "./personal-data/restricted-persons.ts";
import { RETENTION_SUBSCRIBER } from "./personal-data/retention.ts";
import { withStoredMarks } from "./personal-data/stored-marks.ts";
import { transferredStores } from "./personal-data/stores.ts";
import type { TenantExportPart } from "./personal-data/tenant-export.ts";
import {
  type AppProject,
  moveFormerTenantKey,
  type RemovedStaleTenantKeys,
} from "./personal-data/tenant-key-stores.ts";
import type { TenantKeys } from "./personal-data/tenant-keys.ts";
import { witnessedWrapping } from "./personal-data/witness.ts";
import { keylessWrapping, type PersonalKeys } from "./personal-data/wrapped-keys.ts";
import { createDelayedPolicies } from "./policy/delayed.ts";
import { createPorts, type TestChoice } from "./ports/ports.ts";
import { buildPortReturns, portsByCategory } from "./ports/returns.ts";
import { buildProcesses, withProcessIdentities } from "./process/build-processes.ts";
import { buildQueries } from "./query/build-queries.ts";
import { createQueryRunner } from "./query/runner.ts";
import {
  adapterForReadModel,
  buildReadModels,
  checkReadModelPersons,
  readModelsMarkPersonal,
  readModelsMarkPersonalData,
  readModelsProjectForgetting,
} from "./read-model/build-read-models.ts";
import { settleNewerTables, takeTables } from "./read-model/newer-tables.ts";
import { createReadModelDatabases, watchedDatabasesOf } from "./read-model/read-model-databases.ts";
import {
  REDACTION_REBUILD_BATCHES,
  type RebuildReadModelResult,
  rebuildReadModelWith,
} from "./read-model/rebuild.ts";
import { openReadModelSealing, settleReadModels } from "./read-model/sealing.ts";
import { createServing, scrubbedReadModels, servingDigest } from "./read-model/serving.ts";
import { createSettledScrubs } from "./read-model/settled-scrubs.ts";
import {
  createStrandedReadModels,
  dropStrandedReadModels,
  keepDeclaredReadModels,
  openDroppedTables,
  strandedDatabasesOf,
} from "./read-model/stranded-read-models.ts";
import { buildRecipients, currentAddress, recipientRenames } from "./recipients/build.ts";
import { createDisclosures } from "./recipients/gate.ts";
import { recipientStatuses } from "./recipients/listing.ts";
import {
  createRecipientCatchUp,
  createRecipientDelivery,
  createRecipientNotices,
} from "./recipients/notices.ts";
import {
  localPendingRecipients,
  type PendingRecipients,
  pendingRecipientsToRead,
  recordedPendingRecipients,
  withPendingDeclarations,
} from "./recipients/pending.ts";
import { createRecipientLedger } from "./recipients/recipient-ledger.ts";
import type { CapturedFailure } from "./reproduction/reproduce.ts";
import {
  type CapturedSamples,
  type CaptureStoredSamplesOptions,
  captureStoredSamples as captureSamples,
} from "./samples/capture.ts";
import { createScheduledCommandWorker, type ScheduledCommandWorker } from "./scheduler/worker.ts";
import { withCommittedEvents } from "./shared/committed-events.ts";
import { guardedLogger } from "./shared/guarded-logger.ts";
import { ignoredRetries, type PendingRetries } from "./shared/pending-retries.ts";
import { createRestoreWatch } from "./shared/restores.ts";
import type { UnreadableStatus } from "./shared/retention-status.ts";
import type { WorkVouch } from "./shared/work-vouch.ts";
import { teedTracer } from "./span-recorder.ts";
import { type AppStatus, readAppStatus } from "./status.ts";
import { type TracerFunction, tracer } from "./telemetry.ts";
import { tenantIdOf } from "./tenant.ts";
import {
  createFenceWatch,
  createFreezeKeeper,
  type FencedStores,
  type FenceWatch,
  fenceAwareLogger,
  type TenantFrozenResult,
  whollyFrozen,
} from "./tenant-fences.ts";
import { type Witness, witnessedConfig, witnessHooksOf } from "./witness.ts";

/**
 * What `catchUpReadModels` waits for: every read model when empty, or only what one dispatch
 * changed when `through` holds its result.
 */
export interface CatchUpReadModelsArgs {
  readonly through?: DispatchResult;
}

/**
 * What a request sees of a running app, wherever the app runs: the `BoundaApp` itself, or a
 * Durable Object reached through `connect` from `@bounda-dev/cloudflare`. The `bounda`
 * context of `@bounda-dev/react-router` holds one.
 */
export interface BoundaClient<R extends Registry = AppRegistry> {
  readonly commands: CommandsFacade<R>;
  /**
   * Each query runs as the client's actor, which its `repository` and `handler` receive. A query
   * of a read model with fields marked `.personal()` is recorded in the access log, as
   * `exportPersonalData` is, naming the persons of the rows it read, whether it resolves or
   * rejects.
   */
  readonly queries: QueriesFacade<R>;
  /**
   * How far each subscriber is behind the head of the global stream. To tell a subscriber at rest
   * from one behind, it reads the events after each checkpoint, less than one batch, once per
   * distinct checkpoint: on a Durable Object those are rows read, billed on every call. A
   * checkpoint or a backfill that cannot be read is logged and reported unreadable, `maxLag` then
   * `null`; rejects only when the stream itself, its head or the events past a checkpoint, cannot
   * be read.
   */
  getLag(): Promise<AppLag>;
  /**
   * Where the runtime's background work stands, as the database says: the versions of its tables,
   * every subscriber's lag and last failure without its text, the backfill of personal data, the
   * forget ledger's reconciliation, the key rotation, the retention and the purge of dead letters.
   * What `bounda status` prints. Records nothing in the access log: none of it is personal data.
   * Never rejects for a store it cannot read: that part is logged and reported unreadable, and
   * `unreadableParts` names every such part.
   */
  status(): Promise<AppStatus>;
  /**
   * Each subscriber's last failure with its text opened; each call that finds one is recorded in
   * the access log, as `exportPersonalData` is.
   */
  readonly subscriberFailures: SubscriberFailures;
  readonly events: GlobalStream;
  /**
   * Retrying and discarding a letter is acted by the client's actor, as `as` says. Each call but
   * `count` is recorded in the access log, as `exportPersonalData` is.
   */
  readonly deadLetters: Pick<DeadLetters, "list" | "retry" | "discard">;
  /**
   * Rebuilds one read model from the whole stream into a fresh table and swaps it in, without
   * taking it offline. A Durable Object runs the first slice and resolves with `done: false`
   * when more remain, which its alarm runs.
   */
  rebuildReadModel(name: string): Promise<RebuildReadModelResult>;
  /**
   * Forgets a person: deletes the keys their personal fields are encrypted with, one per
   * category, so every event of theirs, and the state of every process instance that names them,
   * reads those fields as `null` from now on, the instance carrying on, and appends
   * `PersonalDataForgotten` to the stream `bounda:<personId>`, which every read model that
   * projects personal fields handles. With `categories`, only those, as when a consent is
   * withdrawn. A category an exemption of article 17(3) applies to is kept instead, restricted,
   * until its retention ends, unless `objection` leaves it none. Both happen together or not at
   * all. Resolves like a command, so `catchUpReadModels({ through })` waits for those read
   * models. Rejects with
   * `ValidationError` an empty id, or categories that are empty or that the app does not have.
   * With `runtime.personalData.forgetLedger`, the forgetting is in the ledger before it commits:
   * one that rejects after that still forgets what it asked for at the next reconciliation, and
   * calling again is safe; a ledger that does not take it rejects with
   * `ForgetLedgerUnavailableError`, forgetting nothing. Recorded in the access log however it
   * ends, naming no one, with the forgetting's event; a hook that throws once it forgot leaves the
   * record at the logger at `error` and rejects with what it threw.
   */
  forget(personId: string, options?: ForgetOptions): Promise<StoredDispatch>;
  /**
   * Everything the store holds that names a person, for them to take away: their events, with
   * the fields marked `personal` opened (`null` each once they are forgotten) and nothing else of
   * the payload, among them the lifecycle events of the process instances whose state names them,
   * the scheduled commands that hold such fields of theirs, and the dead letters of
   * work about them, with the error text sealed under their key opened, and the rows of every read
   * model with a field marked `.person()` that name them, with their fields marked `.personal()`.
   * A field left unmarked and whatever a policy sent out are not in it. Recorded in the access log,
   * `bounda.audit.ts`'s `onPersonalDataAccess` or the app's logger at `info` without it: as
   * `started` once it read the header, then again before it settles, whether it resolves or fails;
   * rejects with what the hook throws. Rejects with `ValidationError` an empty id, recorded as
   * `refused` and naming no one. When the person was forgotten, restricted, lifted or redacted
   * while it read, it reads them again, each reading recorded, and rejects with `ConcurrencyError`
   * after `runtime.commands.concurrencyRetries` more. Holds the whole export in memory: for a long
   * history, `streamPersonalData`. Text the app's code wrote while it read data of someone else
   * besides the person, an error's or a remembered rejection's, may quote it, so article 15(4)
   * holds it back: it reads `null`, named in its record's `withheld`, unless `includeWithheld`
   * opens it for the controller to weigh. An app under two laws or more says in `laws` which of
   * them the export is asked under, and the export tells what those say, in its type too; rejects with
   * `ValidationError`, recorded as `refused`, without them, and under any number of laws `laws`
   * that are not the app's, each once.
   */
  readonly exportPersonalData: ExportPersonalData;
  /**
   * The same export, handed out a part at a time as it is read, a page of records at most held at
   * once, whatever the person's history: the header first, then every record, section by section,
   * which `personalDataExportJson` writes as the same JSON document. Resolves once the header is
   * read and recorded in the access log as `started`, so a refusal, or a hook that throws, rejects
   * before anything is handed out. Recorded again, with the same `exportId`, when the reading
   * ends, with what it handed out by then: `ok` at the end, `failed` when a part rejects,
   * `cancelled` when its reader stops early, as `for await` does on `break` or a response body
   * when the client goes away. One its reader neither ends nor stops keeps its `started` alone.
   * Rejects the reading with `ConcurrencyError` when the person was forgotten, restricted, lifted
   * or redacted while it read, once everything was read: a new export reads them as they are.
   */
  readonly streamPersonalData: StreamPersonalData;
  /**
   * The recipients of a person's data, as the export lists them, for the person to be told of on
   * request (article 19): those disclosed data of theirs, recorded as the port called them, with
   * the identity the port declared then; those presumed to hold it, declared after it existed or
   * after a restore without a forget ledger; and those declared for a category of theirs that may
   * still receive it. Recorded in the access log as the export is. Rejects with `ValidationError`
   * an empty id, recording nothing.
   */
  recipientsOf(personId: string): Promise<readonly PersonRecipient[]>;
  /**
   * The privacy laws the tenant is under, in the order `bounda.personal-data.ts` names them: those
   * `runtime.personalData.laws` gives it, or every one of the app without it. What an export can be
   * asked under, so the code keeps no list of its own. Records nothing in the access log: none of it
   * is personal data.
   */
  getLaws(): Promise<TenantLaws>;
  /**
   * Restricts the processing of a person's data on a ground of article 18(1), of some categories
   * or of the person as a whole: from then on it is only kept. A command that touches a person
   * restricted as a whole, or would read or write data of theirs it covers, is refused with
   * `ProcessingRestrictedError` before its handler runs; a policy, process step or scheduled
   * command that would waits as a dead letter with that code, retried once it is lifted; a query
   * leaves their rows out; a dead letter keeps their data sealed. A basis of article 18(2) named
   * explicitly lets each through, recorded. Records it and appends `ProcessingRestricted` to the
   * stream `bounda:<personId>` together, cancelling a lift announced on the ground, and resolves
   * like a command, so `catchUpReadModels({ through })` waits for the read models. A restriction
   * that adds nothing appends nothing and resolves without events. `forget` and the export stay
   * allowed. Rejects with `ValidationError` an empty id, a ground article 18(1) does not name,
   * categories that are empty or that the app does not have, or `objection-pending` of a category
   * no objection under article 21(1) is weighed for, one not on `public-task` or
   * `legitimate-interests` or for `direct-marketing`, or of the person as a whole while the app has
   * such a category. Recorded in the access log as `forget` is.
   */
  restrict(personId: string, options: RestrictOptions): Promise<StoredDispatch>;
  /**
   * Lifts the person's restrictions on `ground`, every ground without it, of `categories`, every
   * category without them. Article 18(3) asks that the person be told first: with a `notice`
   * duration it appends `ProcessingRestrictionLiftAnnounced`, which the app tells them from, and
   * lifts that long after, unless a `restrict` on the ground comes first; with `"given"` it lifts
   * at once. A lift appends `ProcessingRestrictionLifted`, and the runtime then retries, in the
   * background, every dead letter the restriction caused, in order. Nothing to lift appends
   * nothing and resolves without events. Rejects with `ValidationError` an empty id, a missing or
   * non-positive notice, an unknown ground or category, or categories of a restriction of the
   * person as a whole. It first commits what the forget ledger's stores, in force and former, hold
   * of the person that the database lacks, changing nothing while it cannot: it rejects with
   * `ForgetLedgerUnavailableError` while one of them cannot be read, with
   * `ForgetLedgerEntryAheadError` while one holds an entry of the person only newer code knows, and
   * with `CategoryAheadError` while such a change names a category the app neither declares nor
   * retires. Recorded in the access log as `forget` is, and so is the lift once its notice runs out.
   */
  unrestrict(personId: string, options: UnrestrictOptions): Promise<StoredDispatch>;
  /**
   * Rectification (article 16): seals for good the fields named of the events named, each one an
   * event of the person's export with the personal fields whose value is wrong, so from then on
   * they read as `null`, as forgotten ones do, everywhere: every handler, upcaster and rebuild
   * reads `null`, the export lists the redaction and never the old value, and every read model
   * that holds the person's personal fields writes `null` over each copy of an old value as it
   * projects the `PersonalDataRedacted` appended to the stream `bounda:<personId>`, over every
   * personal value of the person when it projects an event type the redaction reached, until the
   * worker has rebuilt it in the background so nothing derived from an old value is left. Snapshots of
   * those streams go, the answers remembered of the person are erased, so a dispatch under one of
   * their idempotency keys runs nothing until it expires, and so do the scheduled commands and dead
   * letters whose payload holds an old value; an error text quoting one is sealed for good.
   * Append the corrected value as an event of the app's own. Resolves like a command, so
   * `catchUpReadModels({ through })` waits for the read models. A field no key of the person
   * opens any more, redacted or forgotten already, is left as it is, and nothing left to redact
   * appends nothing. With `runtime.personalData.forgetLedger`, the redaction is in the ledger
   * before it commits, and a restore applies it again. Allowed while the person's processing is
   * restricted. Rejects with `ValidationError` an empty id, no events, a field the event type does
   * not mark `personal`, and an event the store does not hold or that does not name the person,
   * also when its commit finds it so, the event gone or the field moved since: that refusal is
   * committed in its place and withdrawn in the forget ledger, so no reconciliation applies it
   * later. When the ledger does not take the withdrawal, it rejects instead with
   * `ForgetLedgerUnavailableError`, whose `refusal` says why it was refused, and the redaction stays
   * refused while the database stands. Recorded in the access log as `forget` is.
   */
  redact(personId: string, options: RedactOptions<R>): Promise<StoredDispatch>;
  /**
   * Forgets the tenant the app serves, `tenant` naming it as a check: its key is destroyed in the
   * tenant key store, so nothing personal of the tenant opens again, in the database, in a backup
   * or in a Durable Object's copy, then `TenantForgotten` is appended, every person's key, the
   * database's key, every snapshot and remembered answer go, and the rows of the read models that
   * may hold personal data are deleted. What stays is the skeleton: ids, event types, positions,
   * times and the fields no schema marks. From then on the app serves nothing: every call rejects
   * with `TenantForgottenError`, here at once and on another instance within
   * `TENANT_CHECK_INTERVAL_MS`, and only the notices to the recipients of the tenant's data go out.
   * Every copy of the tenant's key left in a tenant key store its configuration no longer names
   * is removed too, as `removeKeyCopies` does, and `keyCopies` says what was left. Calling it again resolves to the same forgetting,
   * and tries the copies left again. Rejects with `ValidationError`, forgetting
   * nothing, when `tenant` is not the app's, or while a person holds a key of a category whose
   * basis is `legal-obligation`, or was until a change that still waits (see
   * `personalDataChanges`), unless `despiteLegalObligations`; with `ConfigurationError` in an
   * app without keys. Recorded in the access log as `forget` is, with how many copies it removed.
   */
  forgetTenant(tenant: string, options?: ForgetTenantOptions): Promise<TenantForgottenResult>;
  /**
   * Hands every piece of data the runtime holds of the tenant back to the controller, as article
   * 28(3)(g) of the GDPR asks of a processor at the end of its services, before `forgetTenant` or
   * instead of it: every person, with their restrictions and the recipients of their data, every
   * event of the stream up to its head, every scheduled command, dead letter, subscriber failure
   * and remembered answer, every row of every read model and every entry of the forget ledger,
   * each with every value opened, `personal` or not, nothing held back, a value forgotten or
   * redacted `null`; never a key. A part at a time, a page of records at most held at once, in the
   * order `TenantExportPart` says, which `tenantExportJsonLines` writes as a file and
   * `readTenantExport` reads back and checks. Resolves once the header is read and recorded in
   * the access log as `started`; recorded again when the reading ends, `ok`, `failed` or
   * `cancelled`, with how many parts of each kind it handed out. Rejects the reading with
   * `ConcurrencyError`, without its `end` part, when the stream moved past the header's
   * `position` while it read. Rejects with `ValidationError`, recording it `refused`, when
   * `tenant` is not the app's, or while the tenant is not frozen with `freezeTenant` in every
   * store: the export is then one cut of all of them, which nothing changes while it reads.
   */
  exportTenant(tenant: string): Promise<AsyncIterable<TenantExportPart>>;
  /**
   * Freezes the tenant the app serves, `tenant` naming it as a check, so `exportTenant` hands it
   * back as one cut: from then on no write of the tenant lands, from this instance or any other,
   * however long ago it last read the tenant. The database, every read model's, the forget ledger
   * and the tenant key store each refuse it with `TenantFrozenError` and keep nothing of it, and
   * the background work waits. Reads go on. What the forget ledger recorded and the database did
   * not hold yet is committed first, so the stores agree. Resolves once every store is frozen, to
   * since when; calling it again resolves to the same freeze, finishing one cut short. Beside
   * another freeze or an unfreeze of the tenant, on this instance or another, and whatever stops or
   * stalls between two of their steps, the database's fence is never raised while the ledger's is
   * open, and no read model's stays raised once the database's is lowered: a freeze that resolves
   * leaves every fence raised, unless an unfreeze lowered them after. Rejects
   * with `TenantForgottenError` for a forgotten tenant, and with `ValidationError` when `tenant`
   * is not the app's. Rejects too while the ledger holds an entry this code cannot commit yet,
   * raising no fence of the database's and lowering the ledger's it raised once the database's
   * stands open: `ValidationError` for a redaction that waits to apply whole to an event stored in
   * an older shape, `SchemaAheadError` for one that names an event's fields in a schema version
   * newer code reads, `CategoryAheadError` for a category newer code declared. Every other entry
   * the ledger held is committed to the database by then, and stays so.
   */
  freezeTenant(tenant: string): Promise<TenantFrozenResult>;
  /**
   * Lifts `freezeTenant`: every store takes the tenant's writes again, and the background work
   * goes on, here at once and on another instance within `TENANT_CHECK_INTERVAL_MS`. Resolves
   * once every fence is lowered, the ledger's last, and the tenant key record no longer says
   * frozen, unless a freeze raised them after; at once for a tenant not frozen. Rejects as
   * `freezeTenant` does.
   */
  unfreezeTenant(tenant: string): Promise<void>;
  /**
   * Puts a new version of the tenant's key in force: new keys are wrapped under it, and the worker
   * rewraps every person's key and the database's key under it in the background. The older
   * versions stay in the tenant key store, opening what a backup holds under them, until
   * `retireTenantKeys`. With `reseal`, after a leak of the persons' keys themselves, the worker
   * replaces every person's key and the database's key by new ones instead, seals again under them
   * everything the store holds of persons, rebuilds the read models that hold personal data and
   * destroys the old keys; `status().keyRotation.reseal` says where it stands. Rejects with
   * `ValidationError` while a reseal keeps the keys it replaced, or, with `reseal`, while one is
   * under way at all; with `ConfigurationError` in an app without keys.
   */
  rotateTenantKey(options?: RotateTenantKeyOptions): Promise<TenantKeyVersions>;
  /**
   * Removes from the tenant key store every version of the tenant's key but the one in force, and
   * resolves to the ids it removed: a backup that holds keys wrapped under them opens nothing
   * personal any more. Rejects with `ValidationError` while a key is still wrapped under one,
   * before twice `UNWRAPPED_KEY_TTL_MS` has passed since the version in force was created, the
   * time every instance takes to wrap under it, and while a reseal keeps the keys it replaced.
   */
  retireTenantKeys(): Promise<readonly string[]>;
  /**
   * What `bounda.personal-data.ts`, or `runtime.personalData.retention`, declares that keeps
   * personal data for less than the database accepted, a shorter retention or an erasure exemption
   * removed, by category: until `acceptPersonalDataChanges` nothing is destroyed that what it
   * accepted keeps, neither by the retention nor by a forgetting. Empty when nothing waits. A
   * declaration that keeps as much or more is accepted by itself when the app starts, as is one of
   * a category no data is held of. Writes nothing.
   */
  personalDataChanges(): Promise<readonly PersonalDataChange[]>;
  /**
   * The same list, each change with what accepting it would have the worker destroy in its next
   * passes: how many persons' data, how many more once their restriction is lifted, and how many of
   * them each recipient would be told of. Reads every person the database holds data of, a page at a
   * time: call it before accepting, not on every request. Writes nothing.
   */
  previewPersonalDataChanges(): Promise<PersonalDataChangesPreview>;
  /**
   * Accepts what `personalDataChanges` lists, and resolves to it: from then on the worker destroys
   * what the declaration no longer keeps, at once and for good. Call it once every instance runs
   * the new declaration: one that starts on the earlier one has it wait again. Recorded in the
   * access log, and in the forget ledger first, so a restore from an earlier backup does not ask
   * again; rejects with `ForgetLedgerUnavailableError`, accepting nothing, when the ledger takes no
   * write, and with `TenantFrozenError` while the tenant is frozen.
   */
  acceptPersonalDataChanges(): Promise<readonly PersonalDataChange[]>;
  /**
   * The same client, acting as `actor`: who does what it does, for the audit trail the event
   * store keeps. Every command it dispatches carries the actor in its metadata, and so does every
   * event that command writes, and every command and event the policies, processes and scheduled
   * commands that follow from it write; so do the events `forget`, `restrict` and `unrestrict`
   * append, and what a dead letter's `retry` writes; and every record of the access log it causes
   * names it, as do the log lines of its dead letters' `retry` and `discard` and of its
   * `rebuildReadModel`. Calling `as` on a bound client acts as the new
   * actor; a client without `as` names nobody. `actor` is an id, such as a user's or a service's,
   * never a name or an email: it is stored in the clear in events that are never deleted. Throws
   * `ValidationError` for an actor that is not a string of 1 to `MAX_ACTOR_LENGTH` characters.
   */
  as(actor: string): BoundaClient<R>;
}

/**
 * What `rotateTenantKey` takes.
 */
export interface RotateTenantKeyOptions {
  /**
   * Replaces every key that seals personal data, and the database's key, by new ones, and seals
   * everything again under them: what recovers from a leak of the database, the tenant key store
   * and the master key at once, after the master key itself is rotated.
   */
  readonly reseal?: boolean;
}

/**
 * The version of the tenant's key in force and the older ones the tenant key store still holds.
 */
export interface TenantKeyVersions {
  readonly kid: string;
  readonly previous: readonly string[];
  /**
   * When the version in force was created, as an ISO timestamp.
   */
  readonly since: string;
}

/**
 * A running Bounda application.
 */
export interface BoundaApp<R extends Registry = AppRegistry> extends BoundaClient<R> {
  readonly config: ResolvedConfig;
  readonly role: RuntimeRole;
  /**
   * The tenant the app serves: `DEFAULT_TENANT` unless its host named another.
   */
  readonly tenant: string;
  /**
   * Starts background work: the dispatcher and the scheduled command worker. For `role: "web"`,
   * only the watch for a database restored under the app, which forgets again at once whom the
   * copy brought back.
   */
  start(): void;
  /**
   * Stops background work, waits for passes in flight and closes every storage connection, then
   * every implementation a `create` export built that has `[Symbol.asyncDispose]`, last built first;
   * one that fails to close is logged and the rest still close. Every call, including one made
   * while a stop is under way, waits for that same stop.
   */
  stop(): Promise<void>;
  /**
   * Runs dispatcher passes and due scheduled commands until nothing moves, or until `maxPasses`
   * rounds when given, and says whether it got there. A retry waiting for its back-off is left
   * for later, except in an app from `createTestApp`, which moves its clock to it, running what
   * falls due on the way, and counts that move as a round, but never to a person's retention
   * deadline, which a test reaches by moving the clock itself; there, nothing else may run on the
   * app meanwhile, since moving the clock also runs out the time of a handler still running. What
   * tests await after dispatching commands, and what a host without a background loop, such as a
   * Durable Object alarm, runs in bounded slices. Works in every role.
   */
  runUntilIdle(options?: RunUntilIdleOptions): Promise<RunUntilIdleResult>;
  /**
   * Reads what the store holds, as stored, into redacted samples for `checkStoredSamples`, from
   * `@bounda-dev/core/testing`, to check that today's upcasters and schemas still read it: events,
   * the state of process instances, and scheduled commands. Keeps up to `perVersion` samples of
   * distinct shape for each event type, each process and each command type, per schema version
   * (a process's is its state's), oldest first, under the names they are stored by. Leaves out
   * events the runtime writes and retired types, and commands no command of the code names; a
   * process's lifecycle events appear only as its state, never among `events`. A value today's
   * marks make personal becomes `null`, as a forgotten read gives it, whether it is sealed or still
   * in the clear for the backfill to seal, as does every other value of a record in an older shape
   * its upcasters cannot read, where its type marks a field, and each person id the record names (an
   * event's person, a scheduled command's `persons`, and whom today's marks name in it), wherever it
   * appears, a stand-in of the same form; anything else is kept as written. Rejects with
   * `ValidationError` a `perVersion` that is not a positive whole number.
   */
  captureStoredSamples(options?: CaptureStoredSamplesOptions): Promise<CapturedSamples>;
  /**
   * Captures the failure a dead letter keeps, whatever its status, for a test to repeat it:
   * `createTestApp({ registry, reproduction })`, from `@bounda-dev/core/testing`, then
   * `app.deadLetters.retry(reproduction.letter.id)`. It reads the letter, its event and each stream
   * its handler read, up to the failure, which it finds out by running the handler again in memory,
   * on a double of every port: nothing is written to the store, and no port is called, but what a
   * handler does outside without a port it does again, in this process. `outcome` says whether it
   * failed the same.
   *
   * Every personal value and every person's id is replaced by one of the same form, the same wherever
   * it appears, and by `null` where the handler could not read it or it has no other form to take,
   * as a boolean. Its copies in other fields are told by the events about each person the captured
   * ones name, read by the handler or not. A copy that cannot be told stays: one written another way,
   * of a value of someone nothing captured names, of one a forgetting destroyed or this code cannot
   * read, or of one too common to be more than a coincidence. The error's message is left out, since
   * it may quote one. The form stays, its length and its signs, and so does every value no mark makes
   * personal. The call opens personal data, so it is recorded in the access log, and rejects with
   * what its hook throws.
   *
   * Rejects with `NotFoundError` when there is no such letter, and with
   * `DeadLetterNotRetriableError` for a recipient's or one of an event of Bounda's own.
   */
  captureReproduction(letterId: string): Promise<CapturedFailure>;
  /**
   * The earliest moment a scheduled command or a process deadline becomes due, a person becomes
   * due for forgetting under `runtime.personalData.retention`, a person's key waits to be
   * rewrapped under `runtime.personalData.keyWrapper`, `runtime.personalData.forgetLedger` is to
   * be read again, after a read that failed or once a ledger that shows entries late has had the
   * time to, or a resolved dead letter outlives `runtime.deadLetters.retention`; `null` when
   * nothing is. A person, a key, a ledger read or a purge that failed counts from the end of its
   * wait, never from now. A host without a polling worker arms its wake-up for it.
   */
  nextDueAt(): Promise<Date | null>;
  /**
   * Runs the projections until every read model reflects the events stored so far. With `through`,
   * only waits for the read models that project the events of that dispatch, until they reach its
   * position, for at most `runtime.dispatcher.catchUp.timeout`: what a request that reads its own
   * writes needs, and it then never rejects: a read model it cannot read is logged and left
   * behind. Policies, processes and scheduled commands are left to the background. Works in every
   * role.
   */
  catchUpReadModels(args?: CatchUpReadModelsArgs): Promise<void>;
  /**
   * Rebuilds one read model from the whole stream into a fresh table and swaps it in, without
   * taking it offline, or, with `maxEvents`, advances it by one slice and pauses. See
   * `rebuildReadModel`.
   */
  rebuildReadModel(
    name: string,
    options?: RebuildReadModelOptions,
  ): Promise<RebuildReadModelResult>;
  /**
   * The read models of the registry whose rebuild is paused, waiting for another
   * `rebuildReadModel` call.
   */
  pendingRebuilds(): Promise<readonly string[]>;
  /**
   * The handler runs that gave up, and what to do about them: list, retry or discard.
   */
  readonly deadLetters: DeadLetters;
  /**
   * Commits again each forgetting an entry names, of the categories it asked for, as a
   * reconciliation does: unless the store holds the `PersonalDataForgotten` the entry names by
   * `eventId`, and only while the person holds a key in force it covers and names, any such key
   * when it names none; a whole entry under its own id, time and reason, a bare
   * person's id as a request. What `bounda forget --from` runs, for persons forgotten again by
   * hand, as a backup older than the ledger's `keepFor` needs; with
   * `runtime.personalData.forgetLedger`, the ledger is reconciled first, as `applyAgain` does, and
   * each is recorded in it first: a bare id as
   * `forget` records it, a whole entry as the record of its application, made now and naming it,
   * which the reconciliation of a copy taken before then reads and commits again. Resolves to the
   * ids of the persons it forgot, in order. Rejects with `ValidationError` an entry without a
   * person's id, or an `actor` that `as` would refuse, and with `ForgetLedgerEntryAheadError` an
   * entry that records what only newer code knows, before forgetting anyone; with
   * `ForgetLedgerUnavailableError` once the ledger does not take one, having forgotten those
   * before it. Recorded in the access log as `forget` is, with how many it forgot.
   */
  forgetAgain(
    entries: readonly ForgetAgainEntry[],
    options?: ForgetAgainOptions,
  ): Promise<readonly string[]>;
  /**
   * Applies again each forget ledger entry, of every kind, in the order given, as the
   * reconciliation applies it, decided by the same checks in the transaction that applies it: a
   * forgetting, a change of restrictions, a redaction, or a disclosure, each under its own id and
   * time. A restriction whose commit the entry does not say the ledger read is applied after the
   * rest, as the reconciliation applies it: it calls off the lifts announced it finds standing on
   * its ground, so give those in the same call, or in one before. What `bounda forget-ledger apply` runs, for entries no app of the tenant reads, as those
   * `bounda forget-ledger stranded` lists. It reconciles the forget ledger first, as a start does.
   * Each found due is applied only once
   * `runtime.personalData.forgetLedger` holds the record of its application, made now and naming
   * it, whose `appliedAgain` the reconciliation of a copy of the database taken before then reads
   * and applies again, and which is pruned `keepFor` after it. One that ledger holds where the
   * reconciliation reads it is left to the reconciliation. Safe to run again: what the database
   * holds is `held`. Resolves to what each one did. Rejects with `ValidationError` an entry
   * without a person's id, or an `actor` that `as` would refuse, and with
   * `ForgetLedgerEntryAheadError` an entry that records what only newer code knows, before applying
   * any; with
   * `ForgetLedgerUnavailableError` once the ledger does not take a record, having applied those
   * it applied before it. Recorded in the access log as `forget` is, with what it did of each
   * kind.
   */
  applyAgain(
    entries: readonly ForgetLedgerEntry[],
    options?: ApplyAgainOptions,
  ): Promise<readonly AppliedAgain[]>;
  /**
   * Says the database was restored from a copy: what `bounda restored` runs after restoring while
   * the app was stopped, without a forget ledger that tells it. Counts the restore, so every
   * running instance starts its background jobs over, clears the holds the copy brought back, and
   * reconciles the forget ledger at once when there is one. A restore made under a running app,
   * or while it was stopped with a ledger, is found without it. Counts each restore once: one
   * that failed once the forget ledger took its mark is finished by this instance's next pass, by
   * being made again or by the next start, whichever comes first. While the database stands exactly
   * where handling the last restore left it, it counts nothing, starts nothing over and resolves
   * `counted: false`, as the database cannot tell a declaration made again from a copy taken at
   * that moment: `again` counts that copy.
   */
  restored(options?: RestoredOptions): Promise<RestoreDeclaration>;
  /**
   * Removes every copy of the tenant's key left in a tenant key store its configuration no longer
   * names, on the terms `removeStaleTenantKeys` sets, despite no lost key, as `forgetTenant` does
   * once the tenant is forgotten; a start runs it first while the store in force holds no record
   * of the tenant and a former store may, so its only record moves into the store in force rather
   * than a key being made anew, and the start is refused while one may hold it and none moved.
   * The tenant's own app is the one writer of its record, so it removes a copy from a store each
   * tenant's own writer alone writes too, as KV is. Given `project`, as `boot` creates the app, it
   * reaches every store the project's configurations can name; without it, those its own
   * configuration names, `formerTenantKeys` included, as a Durable Object's, which
   * `createWorker`'s `scheduled` calls for every tenant a former store holds.
   * Serves a forgotten tenant too. Never rejects: what it leaves is in `refused` and `unreached`,
   * and logged. Each copy judged is recorded in the access log, naming no one; a record the hook
   * fails to take is logged at `error`. A copy holding the tenant's forgetting while the store in
   * force holds a live record of it is left unless `despiteForgetting`.
   */
  removeKeyCopies(options?: RemoveKeyCopiesOptions): Promise<RemovedStaleTenantKeys>;
}

export interface RemoveKeyCopiesOptions {
  /**
   * Removes too a copy holding the tenant's forgetting while the store in force holds a live
   * record of it, the tenant made anew since: only for a tenant meant to live again, as
   * `bounda tenant-key remove-stale --despite-forgetting` does in Node. Defaults to `false`.
   */
  readonly despiteForgetting?: boolean;
}

export interface RestoredOptions {
  /**
   * The database was restored from a copy taken exactly when the last restore was handled: count
   * it though the database stands where that one left it.
   */
  readonly again?: boolean;
}

export interface RestoreDeclaration {
  /**
   * `false` when the database stood exactly where handling the last restore left it and nothing
   * was counted: the declaration was made again, or the copy was taken at that moment, which
   * `again` counts.
   */
  readonly counted: boolean;
}

/**
 * How far behind the background work is: every subscriber's lag, how many process deadlines
 * and restricted retries that came due this process holds back until the reactive runners catch
 * up, and whether the forget ledger was reconciled.
 */
export interface AppLag extends Omit<DispatcherLag, "subscribers" | "maxLag"> {
  /**
   * Every subscriber's lag, or, for one whose checkpoint could not be read, which is logged, that
   * it was not read, with what this process saw it fail on.
   */
  readonly subscribers: readonly (SubscriberLag | UnreadableSubscriberLag)[];
  /**
   * The largest lag; `null` while a subscriber's checkpoint could not be read, which may be the
   * furthest behind, so a health check never takes it for caught up.
   */
  readonly maxLag: number | null;
  readonly waitingDeadlines: number;
  /**
   * `null` without `runtime.personalData.forgetLedger`. `reconciled` is `false` while the ledger
   * could not be read since the app started: a person a restored backup brought back may not be
   * forgotten again yet, and the worker keeps trying.
   */
  readonly forgetLedger: ForgetLedgerLag | null;
  /**
   * `null` when no schema marks personal data. Marks added or changed seal in the background what
   * was written before them: until `caughtUp`, an export or a forget may miss what they now mark
   * in older events, scheduled commands and dead letters. Unreadable, and logged, when where the
   * walk stands could not be read.
   */
  readonly personalDataBackfill: PersonalDataBackfillLag | null | UnreadableStatus;
  /**
   * Whether this instance knows its tenant frozen with `freezeTenant`: the background work waits,
   * and the lag stays where it is, until the freeze is lifted.
   */
  readonly frozen: boolean;
}

export interface ForgetLedgerLag {
  readonly reconciled: boolean;
}

/**
 * How far the runtime has sealed what was written before the personal data marks of now.
 */
export interface PersonalDataBackfillLag {
  /**
   * The global position through which the events are sealed.
   */
  readonly position: number;
  /**
   * Whether the walk has sealed the stream up to its head and every scheduled command and dead
   * letter as the marks of now say. What is written after is sealed as it is written; an
   * instance still on older marks, as in a rolling deploy, makes it `false` again until what it
   * wrote is sealed.
   */
  readonly caughtUp: boolean;
}

export interface ForgetAgainOptions {
  /**
   * Who forgets them again, named in the metadata of each `PersonalDataForgotten` and in its log
   * line, as `as` names who acts: `forgetAgain` lives on the app, not on a client.
   */
  readonly actor?: string;
}

export interface RebuildReadModelOptions {
  /**
   * Project at most about this many events, then pause until the next call.
   */
  readonly maxEvents?: number;
}

export interface RunUntilIdleOptions {
  /**
   * At most this many rounds of one dispatcher pass plus one run of due scheduled commands; in an
   * app from `createTestApp`, a round that moves the clock to a retry counts too. Unbounded when
   * omitted.
   */
  readonly maxPasses?: number;
}

export interface RunUntilIdleResult {
  /**
   * `true` when a round moved nothing: nothing is due, and every subscriber is caught up but for
   * events whose retry waits for its back-off, which an app from `createTestApp` has run too.
   * `false` when `maxPasses` ran out with work left.
   */
  readonly idle: boolean;
  /**
   * The rejections of the commands that policies, processes, the scheduler and dead-letter
   * retries dispatched while it ran, those of the background loop `start()` runs included, in
   * order, so a test can assert the ones it expects. A run that is retried counts them only from
   * the attempt that commits.
   */
  readonly rejections: readonly CommandRejection[];
}

/**
 * `env` is the host's environment, which every port implementation's `create` receives;
 * `EnvSection` says when it is required.
 */
export type CreateAppArgs<R extends Registry> = {
  readonly registry: R;
  readonly config: Config;
  /**
   * Defaults to `silentLogger`.
   */
  readonly logger?: Logger;
  /**
   * Defaults to UUID v7 ids. An id that ends with `:refused`, the form the forget ledger keeps for
   * the withdrawal of a refused redaction, is refused with `ConfigurationError`.
   */
  readonly ids?: IdGenerator;
  /**
   * Defaults to `systemClock`.
   */
  readonly clock?: Clock;
  /**
   * The name of the store this app serves, which every store keeps the tenant's data under and
   * every port implementation's `create` receives as `tenant`. `createBoundaObject` passes the
   * Durable Object's name; leave it out for an app with one store, which then serves
   * `DEFAULT_TENANT`, the same tenant as one that names it. The storage belongs to the first tenant
   * named: an app of another fails to start on it with `ConfigurationError`, as with an empty name.
   */
  readonly tenant?: string | undefined;
  /**
   * For tests: what `createWitness()` from `@bounda-dev/core/testing` returns, which records what
   * the app seals, keeps, logs and traces for `expectForgotten` and the other expectations. Left
   * out, the app records nothing.
   */
  readonly witness?: Witness | undefined;
  /**
   * What `bounda.config.ts` exports as a whole, and its `tenants` export, as `boot` passes them:
   * `forgetTenant` then reaches every tenant key store the configuration can name, and removes
   * the copies of the tenant's key left in those its configuration no longer names.
   */
  readonly project?: AppProject | undefined;
} & EnvSection<R>;

export interface CreateAppFunction {
  <R extends Registry>(args: CreateAppArgs<R>): Promise<BoundaApp<R>>;
}

/**
 * Wires a Bounda application from its registry and configuration. Nothing here touches the file
 * system or Node APIs; `@bounda-dev/core/node` adds `boot()` for that. Storage is opened and the
 * ports' `create` exports run here, so call `stop()` when done.
 */
export const createApp: CreateAppFunction = <R extends Registry>({
  registry,
  config,
  logger = silentLogger,
  ids = uuidV7IdGenerator,
  clock = systemClock,
  env = {},
  tenant,
  witness,
  project,
}: CreateAppArgs<R>): Promise<BoundaApp<R>> =>
  assembleApp<R>({ registry, config, logger, ids, clock, env, tenant, witness, project });

interface TestSeedArgs {
  readonly storage: Storage;
  readonly aggregates: AggregatesRuntime;
  readonly streams: StreamNames;
}

interface TestSeedFunction {
  (args: TestSeedArgs): Promise<{ seal(keys: PersonalKeys): Promise<void> }>;
}

interface AssembleTest extends TestChoice {
  readonly seed: TestSeedFunction;
}

export interface AssembleAppArgs<R extends Registry> {
  readonly registry: R;
  readonly config: Config;
  readonly logger: Logger;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly env: AppEnv;
  readonly tenant?: string | undefined;
  readonly project?: AppProject | undefined;
  /**
   * Given by `createTestApp`: the ports come from the test instead of `config.ports`, and `seed`
   * writes the test's stored history once the storage opens, sealing it once the keys do.
   */
  readonly test?: AssembleTest;
  /**
   * Given by `createTestApp`, whose `runUntilIdle` moves its clock to the retries waiting.
   */
  readonly pendingRetries?: PendingRetries;
  /**
   * Given by `createTestApp`: with `test`, the access log goes here instead of to the registry's
   * `bounda.audit.ts`, and to the logger without it.
   */
  readonly onPersonalDataAccess?: OnPersonalDataAccess | undefined;
  /**
   * Given by `createTestApp`: with `test`, the host log goes here instead of to the registry's
   * `bounda.audit.ts`, and to the logger without it.
   */
  readonly onHostRejection?: OnHostRejection | undefined;
  readonly witness?: Witness | undefined;
  /**
   * Given by `createTestApp`, `false` unless the test chose `runtime.telemetry.errorText`: the
   * text of errors it makes the app log and trace is not searched.
   */
  readonly searchErrorText?: boolean;
  /**
   * Given by `createAppReader`: every store is opened only to be read, and what a start writes is
   * left undone, as on a tenant that never thaws.
   */
  readonly readOnly?: boolean;
  /**
   * Given by `createTestApp`: the forget ledger, in memory, of an app that declares personal data
   * and names none, over an adapter that brings none.
   */
  readonly testForgetLedger?: ForgetLedgerSource | undefined;
}

// A definition without factories opens nothing, as a Cloudflare one outside its object.
const adapterOf = (config: ResolvedConfig): Adapter => {
  if (!isAdapter(config.storage)) {
    throw new ConfigurationError(
      `storage "${config.storage.name}" is a definition without factories. Import the adapter package's factory.`,
    );
  }
  return config.storage;
};

// The fence an app that only reads goes by: its background work never runs.
const NEVER_THAWS: FenceWatch = {
  frozen: () => true,
  check: async () => undefined,
  refused: () => undefined,
};

const NOTHING_TO_FLUSH = { flush: async (): Promise<void> => undefined };

export interface AssembleAppFunction {
  <R extends Registry>(args: AssembleAppArgs<R>): Promise<BoundaApp<R>>;
}

export const assembleApp: AssembleAppFunction = async <R extends Registry>({
  registry: givenRegistry,
  config: writableConfig,
  logger: givenLogger,
  ids: givenIds,
  clock,
  env,
  tenant,
  test,
  pendingRetries = ignoredRetries,
  onPersonalDataAccess,
  onHostRejection,
  witness,
  searchErrorText = true,
  readOnly = false,
  testForgetLedger,
  project,
}: AssembleAppArgs<R>): Promise<BoundaApp<R>> => {
  const givenConfig = readOnly ? readOnlyConfig(writableConfig) : writableConfig;
  const ids = withoutWithdrawalIds(givenIds);
  const tenantId = tenantIdOf(tenant);
  // Attached first, so every store call, log entry and span of the app reaches it.
  const watching =
    witness === undefined
      ? undefined
      : witnessHooksOf(witness).attach({ searchErrorText, tenant: tenantId });
  const rawConfig = watching === undefined ? givenConfig : witnessedConfig(givenConfig, watching);
  const rawLogger = watching === undefined ? givenLogger : watching.logger(givenLogger);
  const appTracer: TracerFunction =
    watching === undefined ? tracer : teedTracer(tracer, watching.tracer);
  // Built from what the start compared from here on, whatever the modules hold later.
  const registry = validateRegistry(givenRegistry);
  // Every law the app declares, which each configuration is resolved under; what the tenant is
  // under is what its resolved configuration names.
  const laws = lawsOf(registry.personalData);
  const unkeyed = resolveConfig(rawConfig, laws, tenantId);
  checkConfigNames({ registry, config: unkeyed });
  const { errorText } = unkeyed.runtime.telemetry;
  // Told of every write a freeze refused, once the app knows of its tenant's fence.
  let fenceRefused: (error: unknown) => void = () => undefined;
  const logger = fenceAwareLogger(guardedLogger(rawLogger, errorText), (error) =>
    fenceRefused(error),
  );
  const keySources = keySourcesOf({
    storage: adapterOf(unkeyed),
    personalData: unkeyed.runtime.personalData,
  });
  // Built first: a master key missing from the environment fails the start before anything opens.
  const master =
    keySources.keyWrapper === null
      ? null
      : await buildKeyWrapper({ definition: keySources.keyWrapper, env });
  // Built before the storage opens and closed after it, so a `create` that fails leaves nothing
  // open; a failure further on closes them again.
  const ports = await createPorts({
    registry,
    env,
    tenant: tenantId,
    logger: guardedLogger(rawLogger, errorText, { thrownAsError: false }),
    clock,
    ...(test === undefined ? { config: unkeyed.ports } : { test }),
  });
  const recordAccess = createAccessLog({
    hook: test === undefined ? registry.audit?.onPersonalDataAccess : onPersonalDataAccess,
    env,
    tenant: tenantId,
    logger,
    clock,
  });
  // What a start that fails has to close, in the order `stop` closes it.
  const opened: (() => Promise<void>)[] = [];
  try {
    // Before anything reads the store in force, which creates the tenant's record when it holds none.
    if (!readOnly) {
      await moveFormerTenantKey({ config: unkeyed, laws, env, tenant: tenantId, recordAccess });
    }
    // Read before the storage opens: its file, and the read models', open under the tenant's keys.
    const files = await openEncryptedFiles({
      formersRead: !readOnly,
      readOnly,
      config: rawConfig,
      laws,
      master,
      tenantKeys: keySources.tenantKeys,
      tenant: tenantId,
      env,
      clock,
      logger,
    });
    // Until the key hierarchy takes it over.
    let filesStore = files.store;
    opened.push(async () => {
      if (filesStore?.close !== undefined) await filesStore.close();
    });
    const keyedConfig = files.config;
    const resolved = resolveConfig(keyedConfig, laws, tenantId);
    // The storage's own, or the one that opens its file under the tenant's keys.
    const adapter = adapterOf(resolved);
    const registered = buildAggregates({ registry, ports: ports.byAggregate, config: resolved });
    checkReadModelPersons({ registry, aggregates: registered });
    checkClassification(registry);
    const builtProcesses = buildProcesses({
      registry,
      aggregates: registered,
      config: resolved,
    });
    const fallback = testForgetLedger ?? adapter.ephemeralForgetLedger;
    const declared = declaresPersonalData({
      marks:
        marksPersonalData({ aggregates: registered, processes: builtProcesses }) ||
        readModelsMarkPersonalData(registry),
      forgets: readModelsProjectForgetting(registry),
      module: registry.personalData,
    });
    // Refused before the storage opens when the registry declares personal data.
    withForgetLedgerInForce({ config: resolved, declared, fallback });
    const raw = await adapter.createStorage();
    opened.unshift(() => raw.close());
    // Before anything is written: the database of another tenant is left as it is.
    checkOwner(await raw.tenancy.get(), tenantId);
    // Before anything is read or written: every stream, snapshot and catalogue entry is kept under
    // the identity of its aggregate's or process's lineage, and the marks and the walk key each
    // event's lineage by the identity recorded.
    const storedLineageNames = await raw.eventStore.lineageNames();
    const recordedLineage = storedLineageOf({
      aggregates: registered,
      processes: builtProcesses,
      names: storedLineageNames,
      types: await raw.eventStore.types(),
    });
    const processDefinitions = withProcessIdentities(
      builtProcesses,
      recordedLineage.aggregates,
      recordedLineage.processes,
    );
    const streams = streamNamesOf({
      aggregates: recordedLineage.aggregates,
      processes: processDefinitions,
    });
    const lineage = {
      ...recordedLineage,
      aggregates: withStreamNames(recordedLineage.aggregates, streams),
    };
    const adapted = withLineage({ storage: raw, names: streams });
    // Before the checks below read the types and marks: seeds land in the storage the app reads.
    const seeded = await test?.seed({ storage: adapted, aggregates: lineage.aggregates, streams });
    // Before anything reads an event: a start refuses what newer code wrote, and every read after
    // tells what it wrote since from what no module reads any more.
    const storedTypes = await adapted.eventStore.types();
    const markedBefore = withStoredMarks(lineage.aggregates, await adapted.eventStore.marksOf());
    const stored = checkStoredTypes({
      types: storedTypes,
      aggregates: markedBefore,
      lineage,
      streams,
    });
    checkStoredCommands(lineage);
    const walked = walkFingerprint({ aggregates: markedBefore, processes: processDefinitions });
    // What a start that fails closes before what it opened earlier.
    const closing = (close: () => Promise<void>): void => {
      opened.unshift(close);
    };
    const backfillLease = await takeBackfillLease({
      opened: adapted,
      walked,
      closing,
      readOnly,
      clock,
      logger,
    });
    // What every start recorded the event types to mark, which a retired type, or a field no longer
    // marked, still holds sealed: read before what needs keys and a ledger is decided.
    const aggregates = withStoredMarks(lineage.aggregates, await adapted.eventStore.marksOf());
    // What the store recorded at the start tells a command newer code added since from one removed.
    const storedCommands = createStoredCommands({
      aggregates,
      eventStore: adapted.eventStore,
      started: storedLineageNames,
    });
    const marksPersonal =
      marksPersonalFields({ aggregates, processes: processDefinitions }) ||
      readModelsMarkPersonal(registry);
    const config = withForgetLedgerInForce({
      config: resolved,
      declared: declared ?? (aggregates.storedMarks.personalData ? RECORDED_PERSONAL_DATA : null),
      fallback,
    });
    const readModelAdapter = (name: string) => adapterForReadModel({ name, config });
    // The app, its clients, and every adapter it opened stand for the witness while it runs.
    const watched = (app: BoundaApp<R>): BoundaApp<R> =>
      watching === undefined
        ? app
        : watchedApp(app, watching, [
            adapter,
            ...Object.keys(config.readModels).map(readModelAdapter),
          ]);
    // The tenant's keys, once the key hierarchy is open: what says this instance knows it forgotten.
    let tenantKeysOpened: Pick<TenantKeys, "forgotten"> | null = null;
    const tenantForgotten = (): boolean => tenantKeysOpened?.forgotten() != null;
    const forgetLedger = await openLedgerInForce({
      config,
      storage: adapter,
      env,
      tenant: tenantId,
      // Read when a write lands, by then the checkpoints below exist.
      watchedCheckpoints: () => watchedCheckpoints(),
      tenantForgotten,
      watching,
      closing,
      recordAccess,
      clock,
    });
    const keepForMs = forgetLedger?.config.keepForMs ?? null;
    const ledgerStore = forgetLedger?.store;
    // Once this instance knows the tenant forgotten, the watch writes as what settles it does.
    const forgottenCheckpoints = adapted.forgotten().checkpointStore;
    const watchedCheckpoints = (): CheckpointStore =>
      tenantForgotten() ? forgottenCheckpoints : adapted.checkpointStore;
    const formerLedgers = formerLedgersOf({
      config,
      storage: adapter,
      env,
      tenant: tenantId,
      watchedCheckpoints,
      tenantForgotten,
      watching,
      closing,
      forgetLedger,
      keepForMs,
      clock,
    });
    // Built once the declaration is, before anything of a person is stored or forgotten.
    let acceptance: DeclarationAcceptance | null = null;
    let recipientDeclarations: RecipientDeclarations | null = null;
    const declarationCurrent = async (): Promise<void> => {
      await acceptance?.current();
      await recipientDeclarations?.current();
    };
    const newKeys = createNewKeys();
    let placing: ValuePlacing | undefined;
    const intentions = createForgetIntentions({
      ledger: forgetLedger?.store ?? null,
      categories: adapted.personalKeys,
      ids,
      clock,
      logger,
      // Read when an intention is written, by then the watch below exists.
      reached: () => restores.reached(),
      declarationCurrent,
      placing: () => placing,
      ...(formerLedgers === null ? {} : { formers: () => formerLedgers.opened() }),
    });
    const unreadLedgerCategoriesAtStart = unreadCategoriesAtStart({
      forgetLedger,
      formerLedgers,
      checkpoints: adapted.checkpointStore,
    });
    // Built further down, and never for a tenant forgotten at the start.
    let settlement: Pick<RestoreSettlement, "found"> | undefined;
    const restores = createRestoreWatch({
      checkpoints: {
        get: (name) => watchedCheckpoints().get(name),
        compareAndSet: (name, expected, position) =>
          watchedCheckpoints().compareAndSet(name, expected, position),
      },
      events: adapted.eventStore,
      marks: restoreMarksOf({ ledgerStore, tenantForgotten }),
      clock,
      logger,
      onFound: (found) => settlement?.found(found),
      keepFound: async () => {
        if (ledgerStore === undefined && formerLedgers === null) return;
        await keepRestoreFound(watchedCheckpoints(), clock);
      },
    });
    const copies =
      ledgerStore === undefined
        ? null
        : createCommittedCopies({ ledger: ledgerStore, keepForMs, clock, logger });
    // Every event this instance commits is the newest the watch knows of until it reads another.
    // What it commits of a forgetting, a restriction or a redaction marks its intention in the
    // ledger committed as soon as the commit returns, ahead of the stream's copy, and a lift or
    // its announcement, which wrote none, is written there then; what the ledger does not take
    // then is appended again before each look for a restore, and at stop.
    const committed = async (events: readonly StoredEvent[]): Promise<void> => {
      for (const event of events) restores.saw(event);
      await copies?.copy(events);
      await acceptance?.stored(events);
    };
    // The declarations of recipients the starts on a frozen tenant could not write, as every read
    // sees them until they are: the tenant key record's once the key hierarchy is open.
    let pendingDeclarations: PendingRecipients = localPendingRecipients();
    const writtenRaw = withPendingDeclarations(
      withCommittedEvents({ storage: adapted, committed }),
      () => pendingDeclarations.held(),
    );
    // What the runtime's own work reads events through, which never takes in what newer code wrote.
    const written = withEventGuard({ storage: writtenRaw, aggregates, stored });
    // A subscriber failure kept from before a rename names its event as it reads now.
    const failureNames = failureUnderCurrentName({ eventStore: writtenRaw.eventStore, aggregates });
    // What settles the tenant's forgetting, and tells its recipients after it, writes through the
    // fence of a forgotten tenant.
    const writtenForgottenRaw = withPendingDeclarations(
      withCommittedEvents({ storage: adapted.forgotten(), committed }),
      () => pendingDeclarations.held(),
    );
    const writtenForgotten = withEventGuard({ storage: writtenForgottenRaw, aggregates, stored });
    // An app whose ports tell recipients reads the head of the stream before each read that opens
    // personal data, so a disclosure can tell whether the person's stream moved since.
    const fenced = [
      ...Object.values(registry.aggregates),
      ...Object.values(registry.readModels),
    ].some((entry) => Object.keys(entry.recipients ?? {}).length > 0);
    // The hierarchy owns the store from here, closing it when it fails.
    filesStore = null;
    const hierarchy = await openKeyHierarchy({
      storage: adapter,
      master,
      tenantKeys: keySources.tenantKeys,
      ephemeral: keySources.ephemeral,
      opened: adapted,
      store: files.store,
      claims: files.claims,
      readOnly,
      tenant: tenantId,
      personal: marksPersonal,
      env,
      clock,
    });
    // Closed last, after the storage, as `stop` closes them.
    if (hierarchy !== null) opened.push(hierarchy.close);
    // An app that names no tenant leaves its database to the first one named, so a project that
    // starts with one tenant can take in more.
    else if (!readOnly && (tenant !== undefined || typeof project?.config === "function")) {
      await bindUnkeyed({
        tenancy: adapted.tenancy,
        tenant: tenantId,
        at: clock.now(),
      });
    }
    tenantKeysOpened = hierarchy?.tenantKeys ?? null;
    if (hierarchy !== null) {
      const recorded = recordedPendingRecipients(hierarchy.tenantKeys);
      pendingDeclarations = readOnly ? pendingRecipientsToRead(recorded) : recorded;
    }
    const pendingWriters = createPendingWriters({
      pendingDeclarations,
      opened: adapted,
      clock,
      logger,
    });
    // The fence each read model's database holds, once they are built.
    const readModelFences: Pick<Storage, "fence">[] = [];
    const frozenInRecord = async (): Promise<string | null> => {
      if (hierarchy === null) return null;
      await hierarchy.tenantKeys.refresh();
      return hierarchy.tenantKeys.frozenAt();
    };
    // An app that only reads raises no fence a copy restored brought back open: it asks the record.
    const frozenSince = async (): Promise<string | null> => {
      const fence = await adapted.fence.read();
      if (fence.state === "frozen") return fence.since;
      if (!readOnly || fence.state !== "open") return null;
      return frozenInRecord().catch((error: unknown) => {
        logger.error("the tenant key record could not be read for the tenant's freeze", { error });
        return null;
      });
    };
    const freezeKeeper = createFreezeKeeper({
      tenant: tenantId,
      storage: adapted,
      readModels: () => readModelFences,
      ledger: forgetLedger?.store ?? null,
      record: frozenInRecord,
      clock,
      logger,
    });
    if (!readOnly) await freezeKeeper.keep();
    // A tenant frozen when the app starts: what the start writes waits for the freeze to lift, and
    // the background work with it. An app that only reads starts as on a tenant that never thaws.
    const fenceAtStart = (await adapted.fence.read()).state;
    const frozenAtStart = readOnly || fenceAtStart === "frozen";
    const fences = readOnly
      ? NEVER_THAWS
      : createFenceWatch({ storage: adapted, clock, logger, frozen: frozenAtStart });
    fenceRefused = fences.refused;
    const thaw = createThaw({ frozenAtStart, logger });
    const keyed = hierarchy?.wrapping ?? keylessWrapping();
    const wrapping = newKeys.over(
      watching === undefined ? keyed : witnessedWrapping(keyed, watching),
    );
    // Opened at once, never inside a transaction: none of a forgotten tenant, whose key is gone.
    const databaseKey =
      hierarchy === null || hierarchy.tenantKeys.forgotten() !== null
        ? null
        : await openDatabaseKey({
            store: readOnly ? indexKeysInMemory(written.indexKeys) : written.indexKeys,
            wrapping,
            clock,
          });
    const storage = appStorage({
      storage: writtenRaw,
      aggregates,
      processes: processDefinitions,
      categories: buildPersonalCategories({
        module: registry.personalData,
        retention: config.runtime.personalData.retention,
        laws: config.runtime.personalData.laws,
      }),
      stored,
      wrapping,
      fenced,
      atRest: databaseKey?.atRest ?? null,
    });
    await seeded?.seal(storage.personalKeys);
    const loader = createAggregateLoader({
      snapshotStore: storage.snapshotStore,
      storedMarks: aggregates.storedMarks,
      logger,
      strict: test !== undefined,
      fenced,
    });
    const readModels = await buildReadModels({ registry, config, logger });
    opened.unshift(() => readModels.close());
    readModelFences.push(...Object.values(readModels.byName).map(({ storage: own }) => own));
    if (!readOnly) await freezeKeeper.keep();
    const strandedReadModels = {
      databases: strandedDatabasesOf({
        readModels: Object.values(readModels.byName),
        adapterOf: readModelAdapter,
        storage: { adapter, checkpoints: adapted.checkpointStore },
      }),
      readModels: Object.values(readModels.byName),
      events: adapted.eventStore,
      logger,
    };
    // Before anything is written of a table that other code may be about to drop.
    if (fenceAtStart !== "forgotten" && !tenantForgotten()) {
      await thaw.unlessFrozen(() => keepDeclaredReadModels(strandedReadModels));
    }
    logClearFields({ readModels: readModels.byName, config, encrypted: files.encrypted, logger });
    const fileEncryptions = createFileEncryptions({ config, clock, logger });
    const { personalCategories, recordedCategories, checkUnreadAgain } =
      await checkDeclaredPersonalData({
        registry,
        config,
        aggregates,
        processes: processDefinitions,
        readModels,
        opened: adapted,
        storedTypes,
        storedLineageNames,
        pendingDeclarations,
        fenceAtStart,
        tenantForgotten,
        unreadLedgerCategoriesAtStart,
        thaw,
        clock,
      });
    const endedTold = createEndedTold({ ledger: forgetLedger?.store ?? null });
    const accepting = createDeclarationAcceptance({
      storage: adapted,
      categories: personalCategories,
      ledger: forgetLedger?.store ?? null,
      ...(formerLedgers === null ? {} : { formers: () => formerLedgers.opened() }),
      newKeys,
      walkAll: async (checkpoints) => {
        if (walked !== null) await walkAgain(checkpoints, walked, 1);
      },
      endedTold,
      clock,
      logger,
    });
    const declarationToRead = createDeclarationToRead({
      storage: adapted,
      categories: personalCategories,
      ledger: forgetLedger?.store ?? null,
      ...(formerLedgers === null ? {} : { formers: () => formerLedgers.opened() }),
      newKeys,
      clock,
      logger,
    });
    const changesWaiting = async () =>
      readOnly ? (await declarationToRead()).changes() : accepting.changes();
    // Before the reconciliation, which forgets again by what was accepted.
    if (fenceAtStart !== "forgotten" && !tenantForgotten()) {
      await thaw.unlessFrozen(() => accepting.settle());
    }
    acceptance = accepting;
    // One list per `runUntilIdle` under way.
    const observers = new Set<CommandRejection[]>();
    const recordRejection = createHostLog({
      hook: test === undefined ? registry.audit?.onHostRejection : onHostRejection,
      env,
      logger,
      clock,
    });
    const recipients = buildRecipients({ registry, categories: personalCategories, ports });
    const recipientLedger =
      ledgerStore === undefined
        ? null
        : createRecipientLedger({
            ledger: ledgerStore,
            ...(formerLedgers === null ? {} : { formers: () => formerLedgers.opened() }),
            renames: recipientRenames(recipients),
            clock,
          });
    const personalReadModels = new Set(
      Object.entries(readModels.byName)
        .filter(([, { layout }]) => layout.personal.length > 0)
        .map(([name]) => name),
    );
    const stores = transferredStores({
      config,
      categories: personalCategories,
      personal: (name) => personalReadModels.has(name),
    });
    const returns = buildPortReturns({ registry, categories: personalCategories });
    const returningPorts = portsByCategory(returns);
    const notices = createRecipientNotices({
      tracer: appTracer,
      recipients,
      aggregates,
      processes: processDefinitions,
      storage,
      config,
      clock,
      recordAccess,
      returns,
    });
    const delivery = createRecipientDelivery({
      recipients,
      notices,
      storage,
      config,
      clock,
      pendingRetries,
      logger,
    });
    const forgottenError = (at?: string): TenantForgottenError =>
      new TenantForgottenError(
        tenantId,
        hierarchy?.tenantKeys.forgotten()?.at ?? at ?? clock.now().toISOString(),
      );
    const keyCopies = createKeyCopies({
      project,
      laws,
      config: unkeyed,
      env,
      tenant: tenantId,
      recordAccess,
      logger,
    });
    const forgettingRecord = createForgettingRecord({
      hierarchy,
      tenant: tenantId,
      keyCopies,
      // The lifecycle is built further down; a record is taken only once the app is assembled.
      forgottenRunner: () => lifecycle.forgottenRunner(),
      recordAccess,
      clock,
      logger,
    });
    const tenantForgetting = createForgettingSettlement({
      registry,
      project,
      laws,
      unkeyed,
      config,
      env,
      tenant: tenantId,
      opened: adapted,
      writtenForgotten,
      writtenForgottenRaw,
      fencedDatabases: [adapted, ...readModelFences],
      readModels,
      openTables: () => openDroppedTables(strandedReadModels),
      dropStranded: () => dropStrandedReadModels(strandedReadModels),
      aggregates,
      processes: processDefinitions,
      stored,
      wrapping,
      fenced,
      recipients,
      returns,
      pendingDeclarations,
      pendingWriters,
      forgetLedger,
      recipientLedger,
      keepForMs,
      restores,
      forgettingRecord,
      forgottenError,
      pendingRetries,
      recordAccess,
      ids,
      clock,
      logger,
      errorText,
      tracer: appTracer,
    });
    if (hierarchy !== null) {
      const forgottenAtStart = hierarchy.tenantKeys.forgotten();
      if (forgottenAtStart !== null) {
        if (!readOnly) await tenantForgetting.settle(forgottenAtStart);
        logger.warn("tenant forgotten: the app serves nothing but the notices to its recipients", {
          tenant: tenantId,
          forgottenAt: forgottenAtStart.at,
        });
        return watched(
          forgottenApp<R>({
            config,
            role: config.runtime.role,
            runner: tenantForgetting.runnerOf(
              hierarchy,
              readOnly ? null : await forgettingRecord.takeOver(hierarchy, clock.now()),
            ),
            forgotten: forgottenError,
            forgetting: forgottenAtStart,
            tenant: tenantId,
            removeKeyCopies: keyCopies.removeKeyCopies,
            copiesOfForgetting: () => keyCopies.copiesRemoved(false),
            recordAccess,
            recordRejection,
            close: async () => {
              if (!readOnly) {
                await copies?.retry();
                await restores.flush();
              }
              try {
                for (const close of opened) await close();
              } finally {
                await ports.dispose();
              }
            },
          }),
        );
      }
    }
    const sealing = await openReadModelSealing({
      layouts: Object.values(readModels.byName).map(({ layout }) => layout),
      keys: storage.personalKeys,
      eventStore: storage.eventStore,
      acceptedDeclaration: storage.acceptedDeclaration,
      categories: personalCategories,
      databaseKey,
      scheduler: written.scheduler,
    });
    if (fenceAtStart !== "forgotten" && !tenantForgotten()) {
      await thaw.unlessFrozen(() =>
        takeTables({ readModels: Object.values(readModels.byName), logger }),
      );
    }
    await thaw.unlessFrozen(() =>
      settleReadModels({
        readModels: Object.values(readModels.byName),
        adapterOf: readModelAdapter,
        sealing,
        logger,
      }),
    );
    const declaring = createRecipientDeclarations({
      recipients,
      categories: personalCategories,
      written,
      opened: adapted,
      hierarchy,
      pendingDeclarations,
      pendingWriters,
      recordedCategories,
      ledger: recipientLedger,
      tenant: tenantId,
      readOnly,
      ids,
      clock,
      logger,
    });
    const declaredRecipients = await declaring.declare({ frozen: frozenAtStart });
    recipientDeclarations = declaring;
    const declarationWriters = {
      settlePending: async (): Promise<void> => {
        await pendingWriters.settlePending();
        await declaring.settle();
      },
    };
    const disclosures = createDisclosures({ recipients, storage, intentions, recordAccess, clock });
    // The settlement is built further down; nothing runs before the app is assembled.
    const workVouch: WorkVouch = {
      command: () => restoring.vouch.command(),
      work: () => restoring.vouch.work(),
    };
    const { marks, earlierAnswers, pipeline } = createCommands({
      vouch: workVouch,
      aggregates,
      processes: processDefinitions,
      loader,
      storage,
      disclosures,
      returns,
      observers,
      recordAccess,
      config,
      ids,
      clock,
      logger,
      tracer: appTracer,
    });
    const queryRunner = createQueryRunner({
      tracer: appTracer,
      queries: buildQueries({ readModels }),
      readModels,
      sealing,
      ports: ports.byReadModel,
      recordAccess,
      errorText,
      disclosures,
      returns,
      persons: storage.persons,
      // The dispatcher is built further down; a query only asks once the app is assembled.
      standing: (subscriber) => dispatcher.positionOf(subscriber),
      vouch: { before: (readModel) => readVouch.before(readModel) },
    });
    const { processes, policies, policyExecutor, following } = createReactions({
      vouch: workVouch,
      registry,
      aggregates,
      processes: processDefinitions,
      pipeline,
      storage,
      categories: personalCategories,
      recipients,
      declaredRecipients,
      returns,
      disclosures,
      delivery,
      intentions,
      pendingRetries,
      recordAccess,
      config,
      ids,
      clock,
      logger,
      tracer: appTracer,
    });
    const { retries, letterRetention } = createDeadLetterHandling({
      storage,
      written,
      pipeline,
      aggregates,
      storedCommands,
      policies,
      policyExecutor,
      processRunner: processes,
      processes: processDefinitions,
      recipients,
      notices,
      recordAccess,
      config,
      ids,
      clock,
      logger,
    });
    // Read now: a frozen tenant's head stays where it is until the thaw, whose writes come after.
    const head = await storage.eventStore.lastPosition();
    await thaw.unlessFrozen(() =>
      alignReactiveCheckpoints({
        head,
        checkpointStore: storage.checkpointStore,
        following: following.map((subscriber) => subscriber.name),
      }),
    );
    const ownDatabase = (name: string): boolean => readModelAdapter(name) !== adapter;
    const scrubbed = scrubbedReadModels({ registry, readModels });
    const serving = createServing({ storage: written, digest: servingDigest(scrubbed), clock });
    const stranded = createStrandedReadModels({
      ...strandedReadModels,
      events: writtenRaw.eventStore,
      checkpoints: written.checkpointStore,
      batchSize: config.runtime.dispatcher.batchSize,
    });
    const rebuild = (
      name: string,
      options: RebuildReadModelOptions & {
        readonly actor?: string;
        readonly resumeOnly?: boolean;
        readonly needed?: () => Promise<boolean>;
      } = {},
    ) =>
      rebuildReadModelWith({
        tracer: appTracer,
        registry,
        config: keyedConfig,
        tenant: tenantId,
        name,
        logger,
        wrapping,
        stored,
        walk: { sealedUpTo },
        ...options,
      });
    // The backfill is built further down; nothing is rebuilt before the app is assembled.
    const sealedUpTo = async (position: number): Promise<boolean> =>
      backfill === undefined || (await backfill.sealedUpTo(position));
    const settledScrubs = createSettledScrubs({
      checkpointStore: written.checkpointStore,
      readModels: scrubbed,
      aggregates,
      serving,
      rebuild,
      maxEvents: config.runtime.dispatcher.batchSize * REDACTION_REBUILD_BATCHES,
      databaseOf: readModelAdapter,
      sealedUpTo,
      clock,
    });
    const { recordsActivity, retention, retentionDue } = createRetention({
      aggregates,
      processes: processDefinitions,
      written,
      categories: personalCategories,
      recipients,
      intentions,
      wrapping,
      recordAccess,
      declarationCurrent,
      config,
      ids,
      clock,
      logger,
    });
    if (walked !== null) {
      placing = createValuePlacing({
        storage: written,
        categories: personalCategories,
        aggregates,
        processes: processDefinitions,
        wrapping,
        marks: walked,
        batchSize: config.runtime.dispatcher.batchSize,
        clock,
        sealedForGood: () => settledScrubs.sealed(),
        retentionDue,
        endedTold,
      });
    }
    const { redactions, scrubs: redactionScrubs } = createRedactions({
      aggregates,
      processes: processDefinitions,
      readModels: scrubbed,
      serving,
      settledScrubs,
      written,
      recipients,
      intentions,
      wrapping,
      forgetLedger,
      categories: personalCategories,
      retentionDue,
      endedTold,
      walked,
      heldAtStart: (aggregateType, type) =>
        storedTypes.some((kind) => kind.aggregateType === aggregateType && kind.type === type),
      rebuild,
      onRedacted: watching?.onRedacted,
      config,
      ids,
      clock,
      logger,
    });
    // The dispatcher and its subscribers are built further down; no pass runs before.
    const unprojected = createUnprojected({
      checkpoints: written.checkpointStore,
      subscribers: () => subscribers,
      positionOf: (subscriber) => dispatcher.positionOf(subscriber),
    });
    const reconciliation = createLedgerReconciliation({
      forgetLedger,
      formerLedgers,
      keepForMs,
      tenantForgotten,
      aggregates,
      processes: processDefinitions,
      written: unprojected.over(written),
      categories: personalCategories,
      recipients,
      intentions,
      wrapping,
      retentionDue,
      redactions: { ...redactions, storage: unprojected.over(redactions.storage) },
      recordAccess,
      // It names the ledger's own error itself, which its reconciliation met.
      declarationCurrent: () =>
        declarationCurrent().catch((error: unknown) => {
          throw error instanceof ForgetLedgerUnavailableError ? error.cause : error;
        }),
      config,
      ids,
      clock,
      logger,
    });
    const { reseal, rotation } = createRekeying({
      hierarchy,
      databaseKey,
      aggregates,
      written,
      wrapping,
      readModels,
      rebuild,
      recordAccess,
      config,
      clock,
      logger,
    });
    const backfill = createBackfill({
      walked,
      backfillLease,
      marks,
      reconciliation,
      settledScrubs,
      categories: personalCategories,
      aggregates,
      processes: processDefinitions,
      storage,
      written,
      wrapping,
      recordsActivity,
      retentionDue,
      placing,
      endedTold,
      walkEnded: forgetLedger === null ? undefined : (declaration) => accepting.walked(declaration),
      config,
      clock,
      logger,
      errorText,
      tracer: appTracer,
    });
    // The databases that hold read models and not the stream, each restored apart from it.
    const hosts = restrictedPersonsHosts({
      readModels: Object.values(readModels.byName),
      adapterOf: readModelAdapter,
    });
    const readModelDatabases = createReadModelDatabases({
      databases: watchedDatabasesOf({
        readModels: Object.values(readModels.byName),
        hosts,
        adapterOf: readModelAdapter,
        storage: adapter,
        logger,
      }),
      events: writtenRaw.eventStore,
      reached: written.checkpointStore,
      logger,
    });
    const ledger = ledgerStore ?? null;
    // The worker and the dispatcher are built further down; no pass runs before.
    const restarted: ScheduledCommandWorker["restored"] = (found, options) =>
      worker.restored(found, options);
    const projected = (): Promise<void> => dispatcher.catchUp("projection");
    // What a read hands out is vouched for as a restore requires, and after the scrubs settled
    // while this code did not serve its read models: before the read, and with a forget ledger
    // after it too, which also finds a table gone back to a copy filled before a settling, as its
    // database restored alone, that no watch for a restore tells, and one that took the place of
    // the table the read started on.
    const readVouch: RestoreVouch = {
      before: async (...names) => {
        if (readOnly) return vouchToRead(names);
        const restored = await restoring.vouch.before(...names);
        await settledScrubs.pass(names);
        if (ledger === null) return restored;
        const marks = await settledScrubs.marks(names);
        return async () => {
          await restored();
          await settledScrubs.vouch(names, marks);
        };
      },
    };
    const takeIn = async (): Promise<void> => {
      earlierAnswers.reset();
      // A copy from before a reseal holds the database's keys of then, not those this instance
      // read since.
      await databaseKey?.refresh().catch((error: unknown) => {
        logger.error("the database's key could not be read again", { error });
      });
      // Before the reconciliation the restore brings: the copy takes what was accepted since from
      // the ledger, and nothing is forgotten while it cannot, which the settle logs.
      if (tenantForgotten()) return;
      await accepting.settle().catch(() => undefined);
      // As with whom it was sent to, whom a forgetting applied again tells.
      await declaring.restored();
    };
    // Of an app that only reads, which settles nothing it finds: it refuses to hand it out.
    const copy = createRestoredCopy({
      storage: written,
      restores,
      ledger:
        forgetLedger === null
          ? null
          : { ledger: forgetLedger.store, landing: forgetLedger.landing },
      formers: formerLedgers === null ? null : () => formerLedgers.opened(),
      rules: {
        categories: personalCategories,
        aggregates,
        processes: processDefinitions,
        fingerprint: (marked) =>
          walkFingerprint({ aggregates: marked, processes: processDefinitions }),
        batchSize: config.runtime.dispatcher.batchSize,
        addressOf: currentAddress(recipients),
      },
      clock,
    });
    const vouchToRead = async (names: readonly string[]): Promise<ReadCheck> => {
      const marks = await settledScrubs.marks(names);
      const check = async (): Promise<void> => {
        for (const name of names) await readModelDatabases.vouch(name, { fresh: true });
        await settledScrubs.vouch(names, marks);
        await copy.check();
      };
      await check();
      return check;
    };
    const settling = createRestoreSettlement({
      restores,
      reconciliation,
      copies,
      written,
      ledger,
      readModelDatabases,
      restarted,
      projected,
      takeIn,
      clock,
    });
    const restoring: RestoreSettlement = readOnly
      ? { ...settling, vouch: { ...settling.vouch, before: (...names) => vouchToRead(names) } }
      : settling;
    settlement = restoring;
    // A pass checks first whether the tenant was forgotten elsewhere, once the check exists.
    let tenantCheck: () => Promise<void> = async () => undefined;
    const subscribers = subscribersOf({
      readModels,
      hosts,
      ownDatabase,
      following,
      aggregates,
      storage,
      sealing,
      loader,
      recordsActivity,
      ledger,
      keepForMs,
      test,
      config,
      clock,
      logger,
      errorText,
      tracer: appTracer,
    });
    const passes = createPasses({
      tenantCheck: () => tenantCheck(),
      freezeKeeper,
      fences,
      thaw,
      pendingWriters: declarationWriters,
      fileEncryptions,
      copies,
      restoring,
      unprojected,
      reconciliation,
      readModelDatabases,
      stranded,
      written,
      subscribers,
      positionOf: (subscriber) => dispatcher.positionOf(subscriber),
      clock,
    });
    const failureRetention = createSubscriberFailureRetention({
      store: written.subscriberFailures,
      persons: storage.persons,
      keys: storage.personalKeys,
      subscribers: subscribers.map(({ name }) => name),
      retentionMs: config.runtime.subscriberFailures.retentionMs,
      clock,
      logger,
      recordAccess,
    });
    const dispatcher = createDispatcher({
      tracer: appTracer,
      eventStore: storage.eventStore,
      checkpointStore: storage.checkpointStore,
      subscribers,
      batchSize: config.runtime.dispatcher.batchSize,
      pollIntervalMs: config.runtime.dispatcher.pollIntervalMs,
      backoff: config.runtime.dispatcher.backoff,
      catchUp: config.runtime.dispatcher.catchUp,
      idleIntervalMs: config.runtime.dispatcher.idleIntervalMs,
      ...(storage.notifier === undefined ? {} : { notifier: storage.notifier }),
      lastFailures: createLastFailures({
        storage: written,
        aggregates,
        keys: storage.personalKeys,
        logger,
      }),
      beforePass: passes.beforePass,
      afterPass: passes.afterPass,
      paused: fences.frozen,
      restoring,
      refused: fences.refused,
      clock,
      logger,
      errorText,
    });
    const worker = createScheduledCommandWorker({
      tracer: appTracer,
      storage,
      paused: fences.frozen,
      aggregates,
      storedCommands,
      pipeline,
      processes,
      delayedPolicies: createDelayedPolicies({
        policies,
        aggregates,
        executor: policyExecutor,
        eventStore: storage.eventStore,
        config,
        logger,
      }),
      restrictedRetries: createRestrictedRetries({ storage, retries, clock, logger }),
      retention,
      letterRetention,
      failureRetention,
      rotation,
      reseal,
      reconciliation,
      intentions,
      categories: personalCategories,
      addressOf: currentAddress(recipients),
      recordAccess,
      backfill,
      recipientCatchUp: createRecipientCatchUp({
        recipients,
        delivery,
        storage: written,
        batchSize: config.runtime.dispatcher.batchSize,
      }),
      stranded,
      redactionScrubs,
      restores,
      restoring,
      onRestored: async (found) => {
        dispatcher.restored();
        serving.restored();
        settledScrubs.restored();
        stranded.startOver();
        readModelDatabases.restored();
        restoring.restored(found);
        // The copy may be from before a field was marked, as a start on it would find.
        const settleTables = async (): Promise<void> => {
          const restoredModels = Object.values(readModels.byName);
          await settleNewerTables({
            readModels: restoredModels,
            adapterOf: readModelAdapter,
            logger,
          });
          await settleReadModels({
            readModels: restoredModels,
            adapterOf: readModelAdapter,
            sealing,
            logger,
          });
        };
        // Before the tables, whose blind indexes are computed under the key the copy holds.
        await takeIn();
        // Left for the next pass when it fails, as while the tenant is frozen: the restore is
        // handled once, whatever comes of it.
        await settleTables().catch(() => thaw.defer(settleTables));
      },
      reactive: following.map((subscriber) => subscriber.name),
      standing: dispatcher.positionOf,
      config,
      ids,
      clock,
      logger,
    });
    const standing = readOnly ? { ledger: copy.standing, frozen: frozenSince } : null;
    const lag = createLag({
      dispatcher,
      worker,
      reconciliation,
      backfill,
      fences,
      standing,
      logger,
      aggregates,
    });
    const role = config.runtime.role;
    const due = createDueTimes({
      storage,
      worker,
      retention,
      letterRetention,
      failureRetention,
      rotation,
      reseal,
      reconciliation,
      backfill,
      restoring,
      stranded,
      settledScrubs,
      clock,
    });

    logger.info("bounda app created", {
      role,
      aggregates: everyAggregate(aggregates).map(({ name }) => name),
      readModels: Object.keys(readModels.byName),
    });

    // As stored: a stream under the identity of its lineage.
    const events = createGlobalStream({ eventStore: raw.eventStore });
    const fencedStores: FencedStores = {
      tenant: tenantId,
      storage: adapted,
      readModels: Object.values(readModels.byName),
      ledger: forgetLedger?.store ?? null,
      tenantKeys: hierarchy?.tenantKeys ?? null,
    };
    const status = (): Promise<AppStatus> =>
      readAppStatus({
        config,
        logger,
        lag: async () => ({ ...(await lag.standings()), ...(await lag.known()) }),
        backfill: backfill === undefined ? undefined : () => backfill.status(),
        failures: written.subscriberFailures,
        failureUnderCurrentName: failureNames,
        restores,
        reconciliation:
          standing === null || reconciliation === undefined
            ? reconciliation
            : {
                status: async () => ({
                  ...(await reconciliation.status()),
                  ...(await standing.ledger()),
                }),
              },
        rotation,
        tenant: hierarchy === null ? undefined : () => hierarchy.tenantKeys.status(),
        retention,
        personalDataChanges: changesWaiting,
        letterRetention,
        failureRetention,
        // A record that does not answer is the tenant's status to report: the declarations are
        // read as it held them last.
        recipients: async () => {
          await pendingDeclarations.refresh().catch(() => undefined);
          return recipientStatuses({ storage: written, recipients, laws: personalCategories.laws });
        },
        frozenTenant: async () => {
          const since = await frozenSince();
          if (since === null) return null;
          return { frozenAt: since, whole: (await whollyFrozen(fencedStores)) !== null };
        },
      });
    await reconcileAtStart({
      frozenAtStart,
      thaw,
      restores,
      restoring,
      unprojected,
      reconciliation,
      checkUnreadAgain,
      written,
      readModelDatabases,
      restarted,
      projected,
      clock,
    });
    // Once every check passed, since code from before a rename, a retirement or a merge refuses to
    // start from then on; a forgotten tenant's start writes nothing.
    if (lineage.changes.length > 0 && !tenantForgotten()) {
      await thaw.unlessFrozen(() =>
        recordLineages({
          eventStore: raw.eventStore,
          aggregates: registered,
          processes: builtProcesses,
          logger,
        }),
      );
    }
    const lifecycle = createLifecycle({
      role,
      tenant: tenantId,
      dispatcher,
      aggregates,
      worker,
      watchForRestores: createRestoreLookout({
        freezeKeeper,
        fences,
        thaw,
        pendingWriters: declarationWriters,
        copies,
        restoring,
        unprojected,
        projected,
        readModelDatabases,
        stranded,
        clock,
        logger,
      }),
      lag,
      fences,
      due,
      pendingRetries,
      observers,
      // An app that only reads leaves the forgetting it meets for the app to settle and record.
      tenantForgetting: readOnly
        ? { ...tenantForgetting, settle: async () => undefined }
        : tenantForgetting,
      forgettingRecord: readOnly ? { takeOver: async () => null } : forgettingRecord,
      wrapping,
      copies: readOnly ? null : copies,
      restores: readOnly ? NOTHING_TO_FLUSH : restores,
      readModelDatabases: readOnly ? NOTHING_TO_FLUSH : readModelDatabases,
      stranded,
      readModels,
      storage,
      hierarchy,
      ledger,
      formerLedgers,
      ports,
      clock,
      logger,
    });
    const liveness = createTenantLiveness({ hierarchy, written, lifecycle, forgottenError, clock });
    tenantCheck = liveness.ensureLive;
    const tenantOperations = createTenantOperations({
      tenant: tenantId,
      hierarchy,
      written,
      opened: adapted,
      categories: personalCategories,
      declarationCurrent,
      fileEncryptions,
      forgettingRecord,
      tenantForgetting,
      lifecycle,
      keyCopies,
      forgottenError,
      fencedStores,
      freezeKeeper,
      fences,
      pendingDeclarations,
      pendingWriters,
      ledger,
      restoring,
      reconciliation,
      reseal,
      rotation,
      ids,
      clock,
      logger,
    });
    // What a dead letter's row keeps, identities, as it is handed out.
    const letterNames: LetterNames = { aggregates, policies, processes: processDefinitions };
    const clientOf = createClient<R>({
      aggregates,
      pipeline,
      queryRunner,
      lag,
      status,
      events,
      rebuild,
      sealedUpTo,
      storage,
      written,
      failureUnderCurrentName: failureNames,
      retries,
      letterNames,
      processes,
      intentions,
      redactions,
      categories: personalCategories,
      recipients,
      pendingDeclarations,
      acceptance: { changes: changesWaiting, accept: accepting.accept },
      vouchRecipients: readOnly ? () => restoring.vouch.before() : undefined,
      previewChanges: async () => {
        const { acceptedDeclaration, changes } = readOnly
          ? await declarationToRead()
          : { acceptedDeclaration: written.acceptedDeclaration, changes: accepting.changes };
        return previewChanges({
          storage: {
            acceptedDeclaration,
            persons: written.persons,
            personalKeys: written.personalKeys,
            recipients: written.recipients,
            eventStore: written.eventStore,
          },
          acceptance: { changes },
          categories: personalCategories,
          recipients,
          clock,
          behind: async () => {
            const head = await written.eventStore.lastPosition();
            return Math.max(0, head - (await dispatcher.positionOf(RETENTION_SUBSCRIBER)));
          },
          batchSize: config.runtime.dispatcher.batchSize,
        });
      },
      exportsAs: createExports({
        storage,
        opened: adapted,
        readModels,
        aggregates,
        storedCommands,
        processes: processDefinitions,
        marks,
        letterNames,
        sealing,
        failureUnderCurrentName: failureNames,
        categories: personalCategories,
        recipients,
        returningPorts,
        stores,
        pendingDeclarations,
        ledger,
        fencedStores,
        tenant: tenantId,
        tenantOperations,
        vouch: readVouch,
        liveness,
        recordAccess,
        config,
        ids,
        clock,
      }),
      tenantOperations,
      forgettingRecord,
      restoring,
      liveness,
      lifecycle,
      recordAccess,
      recordRejection,
      tenant: tenantId,
      config,
      ids,
      clock,
      logger,
      errorText,
      tracer: appTracer,
    });
    // What only the app runs by hand, never a client.
    const operations = liveness.guarded({
      rebuildReadModel: rebuild,
      ...createAppliedAgain({
        written,
        ledger,
        formerLedgers,
        intentions,
        redactions,
        retentionDue,
        categories: personalCategories,
        recipients,
        wrapping,
        restoring,
        recordAccess,
        config,
        ids,
        clock,
        logger,
      }),
      restored: restoring.declare,
      captureStoredSamples: (options?: CaptureStoredSamplesOptions) =>
        captureSamples({
          ...options,
          eventStore: raw.eventStore,
          scheduler: raw.scheduler,
          aggregates,
        }),
      captureReproduction: createReproductions({
        registry: givenRegistry,
        env,
        tenant: tenantId,
        written,
        opened: withReadGuard({
          eventStore: withPersonalData({
            eventStore: writtenRaw.eventStore,
            aggregates,
            processes: processDefinitions,
            keys: storage.personalKeys,
          }),
          aggregates,
          stored,
        }),
        aggregates,
        storage,
        basisOf: ({ kind, handler }) =>
          (kind === "process" ? processDefinitions : policies).byName[handler]?.restricted ??
          undefined,
        vouch: restoring.vouch,
        recordAccess,
      }),
    });
    const appMembers: Omit<BoundaApp<R>, Exclude<keyof BoundaClient<R>, "rebuildReadModel">> = {
      config,
      role,
      tenant: tenantId,
      ...lifecycle.running,
      rebuildReadModel: (name, options) => operations.rebuildReadModel(name, options),
      forgetAgain: (entries, options) => operations.forgetAgain(entries, options),
      applyAgain: (entries, options) => operations.applyAgain(entries, options),
      restored: (options) => operations.restored(options),
      captureStoredSamples: (options) => operations.captureStoredSamples(options),
      captureReproduction: (letterId) => operations.captureReproduction(letterId),
      removeKeyCopies: keyCopies.removeKeyCopies,
      pendingRebuilds: lifecycle.pendingRebuilds,
    };
    // The app's own `rebuildReadModel` takes the place of the client's.
    return watched({ ...clientOf(undefined), ...appMembers } as BoundaApp<R>);
  } catch (error) {
    for (const close of opened) await close().catch(() => undefined);
    await ports.dispose();
    throw error;
  }
};
