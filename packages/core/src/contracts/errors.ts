/**
 * Base class for every error thrown by Bounda. `code` is stable across versions and safe to
 * branch on; `message` is for humans.
 */
export class BoundaError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

declare const rejectionBrand: unique symbol;

/**
 * A code a command declares in `rejections` and its message, as only the handler's `reject`
 * produces it.
 */
export interface Rejection<Code extends string = string> {
  readonly code: Code;
  readonly message: string;
  readonly [rejectionBrand]: true;
}

export interface RejectionOfFunction {
  <Code extends string>(code: Code, message: string): Rejection<Code>;
}

export const rejectionOf: RejectionOfFunction = <Code extends string>(
  code: Code,
  message: string,
) => ({ code, message }) as Rejection<Code>;

/**
 * A command's rejection: a rule of the domain forbids what was asked. A handler makes one with
 * `reject(code)`, one of the codes its module declares in `rejections`, never with `new`.
 * `app.commands` throws it to the caller, with the code in `rejected`, and nothing is retried. A
 * policy or process handler gets it as a value instead: its `commands.<name>()` resolves with
 * `rejected` set to the code.
 */
export class DomainError<Code extends string = string> extends BoundaError {
  readonly rejected: Code;

  constructor(rejection: Rejection<Code>, options?: ErrorOptions) {
    super("DOMAIN_ERROR", rejection.message, options);
    this.rejected = rejection.code;
  }
}

export interface ConcurrencyErrorArgs {
  readonly streamId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;
}

/**
 * Thrown when an append finds the stream at a version other than the one the handler decided on,
 * or, with both versions equal, when a person whose personal data the handler decided on was
 * forgotten since. A command is retried `runtime.commands.concurrencyRetries` times before it
 * surfaces.
 */
export class ConcurrencyError extends BoundaError {
  readonly streamId: string;
  readonly expectedVersion: number;
  readonly actualVersion: number;

  constructor({ streamId, expectedVersion, actualVersion }: ConcurrencyErrorArgs) {
    super(
      "CONCURRENCY_CONFLICT",
      `Stream ${streamId} is at version ${actualVersion}, expected ${expectedVersion}`,
    );
    this.streamId = streamId;
    this.expectedVersion = expectedVersion;
    this.actualVersion = actualVersion;
  }
}

/**
 * One validation problem, in the shape produced by Standard Schema compatible validators.
 */
export interface ValidationIssue {
  readonly path: readonly (string | number)[];
  readonly message: string;
}

/**
 * Thrown when a payload or the configuration fails validation.
 */
export class ValidationError extends BoundaError {
  readonly issues: readonly ValidationIssue[];

  constructor(message: string, issues: readonly ValidationIssue[]) {
    super("VALIDATION_FAILED", message);
    this.issues = issues;
  }
}

export interface IdempotencyKeyConflictErrorArgs {
  readonly idempotencyKey: string;
  readonly commandType: string;
}

/**
 * Thrown by a dispatch whose `idempotencyKey` was already used for another command, or for the
 * same command with another payload or `delay`, within `runtime.commands.idempotencyKeyLifetime`.
 * Nothing runs and nothing is stored: a key names one command with one payload, so a second one
 * under it is a bug of the caller, not a retry.
 */
export class IdempotencyKeyConflictError extends BoundaError {
  readonly idempotencyKey: string;

  constructor({ idempotencyKey, commandType }: IdempotencyKeyConflictErrorArgs) {
    super(
      "IDEMPOTENCY_KEY_CONFLICT",
      `Idempotency key "${idempotencyKey}" was already used for a command other than ${commandType} with this payload`,
    );
    this.idempotencyKey = idempotencyKey;
  }
}

export interface IdempotentAnswerErasedErrorArgs {
  readonly idempotencyKey: string;
  readonly commandType: string;
}

/**
 * Thrown by a dispatch whose `idempotencyKey` names a command that ran, but whose answer held
 * personal data since erased: a person it names was forgotten, or had their data redacted. The
 * command does not run again under the key, so a late retry neither repeats its effects nor brings
 * back data a person had erased; once the key expires, after
 * `runtime.commands.idempotencyKeyLifetime`, it is free. The payload is no longer compared, so
 * another command under the key throws this too.
 */
export class IdempotentAnswerErasedError extends BoundaError {
  readonly idempotencyKey: string;

  constructor({ idempotencyKey, commandType }: IdempotentAnswerErasedErrorArgs) {
    super(
      "IDEMPOTENT_ANSWER_ERASED",
      `The idempotency key was used for a command whose answer was erased with personal data, so ${commandType} does not run under it`,
    );
    this.idempotencyKey = idempotencyKey;
  }
}

/**
 * Thrown by an idempotency store asked to record a dispatch under a key that already holds one:
 * a duplicate that ran beside the first lost the race. Whatever the recording was part of rolls
 * back, and the dispatch answers what the key holds instead.
 */
export class IdempotencyKeyTakenError extends BoundaError {
  readonly idempotencyKey: string;

  constructor(idempotencyKey: string) {
    super(
      "IDEMPOTENCY_KEY_TAKEN",
      `Idempotency key "${idempotencyKey}" already holds the outcome of a dispatch`,
    );
    this.idempotencyKey = idempotencyKey;
  }
}

export interface ClaimLostErrorArgs {
  readonly handler: string;
  readonly eventId: string;
}

/**
 * Thrown by an inbox ledger asked to settle or renew a claim by an id it no longer holds: the
 * lease expired and another runner claimed the event. Whatever the settling was part of rolls
 * back, and a rejected renewal stops the attempt before the handler runs again.
 */
export class ClaimLostError extends BoundaError {
  readonly handler: string;
  readonly eventId: string;

  constructor({ handler, eventId }: ClaimLostErrorArgs) {
    super("CLAIM_LOST", `The claim of ${handler} on ${eventId} belongs to another runner`);
    this.handler = handler;
    this.eventId = eventId;
  }
}

export interface DeadLetterSettledErrorArgs {
  readonly id: string;
  /**
   * The status the letter was found in, when it was read.
   */
  readonly status?: string | undefined;
}

/**
 * Thrown when a dead letter is retried or discarded once it is no longer `failed`: another
 * retry or discard settled it first, before or while this one ran. Of two operators settling
 * one letter only the first gets through; a policy's or a scheduled command's retry refused this
 * way writes nothing.
 */
export class DeadLetterSettledError extends BoundaError {
  readonly id: string;

  constructor({ id, status }: DeadLetterSettledErrorArgs) {
    super(
      "DEAD_LETTER_SETTLED",
      status === undefined
        ? `Dead letter "${id}" is no longer failed: another retry or discard settled it`
        : `Dead letter "${id}" was already ${status}`,
    );
    this.id = id;
  }
}

/**
 * Thrown when a dead letter cannot be retried in the app as it now is: its policy, process or
 * scheduled command is no longer in the registry, its policy or process no longer handles the
 * event, or its process instance failed on another step, whose letter has to be retried first.
 * Nothing runs, and the letter stays `failed`.
 */
export class DeadLetterNotRetriableError extends BoundaError {
  constructor(message: string) {
    super("DEAD_LETTER_NOT_RETRIABLE", message);
  }
}

/**
 * Thrown by a scheduler asked to complete, fail, defer or renew a claimed command by a claim it no
 * longer holds: the lease expired and another runner claimed the command, or the command was
 * cancelled. Whatever the settling was part of rolls back, and a rejected renewal stops the run
 * before it starts again, so a run that outlived its claim writes nothing.
 */
export class ScheduledClaimLostError extends BoundaError {
  readonly dedupeKey: string;

  constructor(dedupeKey: string) {
    super(
      "SCHEDULED_CLAIM_LOST",
      `The claim on scheduled command ${dedupeKey} is no longer held: another runner claimed it, or it was cancelled`,
    );
    this.dedupeKey = dedupeKey;
  }
}

/**
 * The code of `ProcessingRestrictedError`, which the letters a restriction leaves behind carry.
 */
export const PROCESSING_RESTRICTED: "PROCESSING_RESTRICTED" = "PROCESSING_RESTRICTED";

/**
 * Thrown by a command that touches a person whose processing is restricted with `restrict`, before
 * anything runs: the one their payload names with `person`, or whose aggregate is the person.
 * Terminal: a reaction that dispatches such a command becomes a dead letter with this code and
 * the person, which `unrestrict` retries. `forget` and the export of the person's data stay
 * allowed.
 */
export class ProcessingRestrictedError extends BoundaError {
  readonly personId: string;

  // The message names no one: it reaches HTTP answers and logs.
  constructor(personId: string) {
    super(PROCESSING_RESTRICTED, "The processing of this person's data is restricted");
    this.personId = personId;
  }
}

/**
 * Thrown when a requested aggregate, read model row or registry entry does not exist.
 */
export class NotFoundError extends BoundaError {
  constructor(message: string, options?: ErrorOptions) {
    super("NOT_FOUND", message, options);
  }
}

/**
 * The app and its stored data do not fit together, which no retry fixes: a malformed configuration
 * or registry at boot, a stored event or a delayed policy run the registry no longer knows, a port
 * a test left out, a read model that needs a rebuild, a query the adapter cannot run.
 */
export class ConfigurationError extends BoundaError {
  constructor(message: string, options?: ErrorOptions) {
    super("INVALID_CONFIGURATION", message, options);
  }
}

/**
 * Thrown by `createApp` when the forget ledger could not be read through: the app does not start,
 * since a person a restored backup brought back could otherwise be read. Thrown too by what reads
 * personal data in an app opened only to be read, for the same reason. `cause` is why the ledger
 * failed. Trying again retries.
 */
export class ForgetLedgerUnreconciledError extends BoundaError {
  constructor(cause: unknown, { reads = false }: { readonly reads?: boolean } = {}) {
    super(
      "FORGET_LEDGER_UNRECONCILED",
      reads
        ? "The forget ledger could not be read, and nothing that may tell of a person is handed out until it is: only it says whether the database is a copy restored from before someone was forgotten"
        : "The forget ledger could not be read, and the app does not start until it is reconciled with it",
      { cause },
    );
  }
}

/**
 * Thrown, in an app with a forget ledger, by a read that found the database restored from an
 * earlier copy, or that ran while the forget ledger was not yet reconciled with such a copy, and by
 * a command, or a retry of a dead letter, while the ledger cannot be reconciled with it: what it
 * read may hold a person forgotten or restricted since, so nothing is handed out and no handler
 * runs. Transient: the same call succeeds once the ledger is reconciled. `cause` is why the ledger
 * failed, when it did.
 */
export class RestoreUnreconciledError extends BoundaError {
  constructor(cause?: unknown, { reads = false }: { readonly reads?: boolean } = {}) {
    super(
      "RESTORE_UNRECONCILED",
      reads
        ? "The database lacks something the forget ledger holds: it was restored from an earlier copy, or a forgetting did not finish. Nothing read from it is handed out until the app reconciles the two, which it does as it starts, and again while it runs. Start it, then read again"
        : "The database was restored from an earlier copy and the forget ledger is not reconciled with it yet: nothing read from it is handed out until it is",
      cause === undefined ? undefined : { cause },
    );
  }
}

const UNAVAILABLE_MESSAGES = {
  forgetting:
    "The forget ledger did not take the intention, or could not be read before a lift or for the personal data declaration accepted since: nothing is forgotten, restricted, redacted or disclosed that it has not recorded, nor lifted before it is read, so nothing was changed; try again",
  "by hand":
    "The forget ledger could not be reconciled first, or did not take the record of what is applied again by hand, which is applied only once recorded: nothing more was applied, what was applied before is held, try again",
  declaration:
    "The forget ledger did not take the acceptance of the personal data declaration, which a restore from an earlier backup would otherwise undo: nothing was accepted, so nothing is destroyed for it yet; try again",
} as const;

/**
 * Thrown by `forget`, and by every other forgetting, restriction, redaction and disclosure, when the
 * forget ledger did not take its intention, by a forgetting when the ledger could not be read for
 * the personal data declaration accepted since, and by `unrestrict` when it could not be read for
 * what it commits first: nothing was changed, and calling again tries again.
 * Thrown too by `acceptPersonalDataChanges`, which then accepts nothing.
 * Thrown too by `applyAgain` and `forgetAgain`, which apply nothing by hand the ledger could not be
 * reconciled first for, or does not record: what they applied before is held, so applying the same
 * list again is safe. Thrown too by `redact`, with `refusal` set, when its transaction refused the
 * redaction and the ledger, which took its intention, did not take its withdrawal: nothing was
 * redacted, and the redaction stays refused while the database stands, but a reconciliation after a
 * restore from a backup taken before the refusal may apply it, and calling `redact` again does not
 * withdraw it. `cause` is why the ledger failed, a `ForgetLedgerTimeoutError` when it did not answer
 * in time.
 */
export class ForgetLedgerUnavailableError extends BoundaError {
  /**
   * Why the redaction was refused, the refusal's message, on the variant `redact` throws; `null` on
   * every other.
   */
  readonly refusal: string | null;

  /**
   * `"by hand"` for what `applyAgain` and `forgetAgain` refuse, and `"declaration"` for what
   * `acceptPersonalDataChanges` does, whose messages say so.
   */
  constructor(cause: unknown, refused?: "forgetting" | "by hand" | "declaration");
  /**
   * A redaction refused, with the message of the refusal, whose withdrawal the ledger did not take.
   */
  constructor(cause: unknown, refused: "refusal", refusal: string);
  constructor(
    cause: unknown,
    refused: "forgetting" | "by hand" | "declaration" | "refusal" = "forgetting",
    refusal?: string,
  ) {
    super(
      "FORGET_LEDGER_UNAVAILABLE",
      refused === "refusal"
        ? `The redaction was refused and nothing was redacted, but the forget ledger, which took its intention, did not take its withdrawal: it stays refused while the database stands, a reconciliation after a restore from a backup taken before it may apply it, and calling redact again does not withdraw it. The refusal: ${refusal}`
        : UNAVAILABLE_MESSAGES[refused],
      { cause },
    );
    this.refusal = refusal ?? null;
  }
}

/**
 * A call to the forget ledger did not settle within `runtime.personalData.forgetLedger.timeout`:
 * the `cause` of `ForgetLedgerUnavailableError` and `ForgetLedgerUnreconciledError`. The call may
 * still land after it.
 */
export class ForgetLedgerTimeoutError extends BoundaError {
  readonly operation: string;
  readonly timeoutMs: number;

  constructor(operation: string, timeoutMs: number) {
    super(
      "FORGET_LEDGER_TIMEOUT",
      `The forget ledger did not answer ${operation} within ${timeoutMs} ms`,
    );
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

/**
 * Thrown by what would write to a database, a tenant key store or a forget ledger opened only to
 * be read, as `createAppReader` opens them: nothing was written.
 */
export class ReadOnlyError extends BoundaError {
  constructor(what: string) {
    super(
      "READ_ONLY",
      `${what} was opened only to be read, and this would write to it. What a start writes is for the app to write: start it with this code and configuration, where they are deployed`,
    );
  }
}

export interface StorageSchemaTooNewErrorArgs {
  readonly scope: string;
  readonly version: number;
  readonly supported: number;
}

/**
 * Thrown when the app opens a database whose Bounda tables a newer version of Bounda migrated:
 * `version` of `scope` is past `supported`, the newest this version knows. The app does not start,
 * and nothing is written: Bounda never takes a schema back. Run the newer version, or restore a
 * backup taken before it migrated.
 */
export class StorageSchemaTooNewError extends BoundaError {
  readonly scope: string;
  readonly version: number;
  readonly supported: number;

  constructor({ scope, version, supported }: StorageSchemaTooNewErrorArgs) {
    super(
      "STORAGE_SCHEMA_TOO_NEW",
      `The Bounda tables of "${scope}" are at schema version ${version}, newer than the ${supported} this version of Bounda supports: a newer version migrated them, and Bounda never takes a schema back. Run that version or a later one, or restore a backup taken before the migration`,
    );
    this.scope = scope;
    this.version = version;
    this.supported = supported;
  }
}

export interface SchemaAheadErrorArgs {
  readonly eventId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly type: string;
  readonly position: number;
  readonly schemaVersion: number;
  /**
   * The schema version this code reads the event's type up to; `null` when it has no module for
   * the type at all.
   */
  readonly known: number | null;
  /**
   * The id of the redaction whose forget ledger entry names the event's fields in
   * `schemaVersion`, where the event itself is one this code reads.
   */
  readonly redaction?: string;
}

/**
 * Thrown when reading an event that newer code wrote after this app started: its schema version is
 * past the one this code knows, or its type is one this code has no module for, and a Bounda writer
 * recorded it in the store's catalogue of event types; and what `freezeTenant` rejects with while
 * the forget ledger holds a redaction that names an event's fields in such a version, `redaction`
 * its id, which this code leaves for that code to apply. It goes away once that code runs on every
 * instance; roll forward, never back. A command that loads such a stream fails with it; a policy,
 * process, scheduled command or deadline waits with back-off and is never dead-lettered; a read
 * model, and every subscriber, stops right before the event; a rebuild pauses, to go on once that
 * code runs, and an export fails whole. A host answers it with 503, for the client to try again.
 */
export class SchemaAheadError extends BoundaError {
  readonly eventId: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly type: string;
  readonly position: number;
  readonly schemaVersion: number;
  readonly known: number | null;
  readonly redaction: string | null;

  constructor({
    eventId,
    aggregateType,
    aggregateId,
    type,
    position,
    schemaVersion,
    known,
    redaction,
  }: SchemaAheadErrorArgs) {
    const knows =
      known === null
        ? `this code has no module for ${aggregateType}.${type}`
        : `this code reads ${aggregateType}.${type} up to schema version ${known}`;
    const event = `${eventId} (${aggregateType}.${type} of ${aggregateType}:${aggregateId}, position ${position})`;
    const met =
      redaction === undefined
        ? `Event ${event} was written with schema version ${schemaVersion} by newer code`
        : `The redaction ${redaction} names the fields of event ${event} in schema version ${schemaVersion} of newer code`;
    super(
      "SCHEMA_AHEAD",
      `${met}, and ${knows}. Deploy that code on every instance; roll forward, never back`,
    );
    this.eventId = eventId;
    this.aggregateType = aggregateType;
    this.aggregateId = aggregateId;
    this.type = type;
    this.position = position;
    this.schemaVersion = schemaVersion;
    this.known = known;
    this.redaction = redaction ?? null;
  }
}

/**
 * Thrown when forgetting would remove keys of a personal category this code neither declares nor
 * found in the store when the app started: newer code declares it, and may keep what it holds, so
 * nothing is forgotten in part. It goes away once that code runs on every instance; roll forward,
 * never back. A forget, a tenant's forgetting and a reaction that forgets fail with it, and wait
 * as `SchemaAheadError` makes them; the retention leaves such keys alone. A lift of a person's
 * restrictions, asked or come due, waits with it too while a change of them the forget ledger
 * holds and the database lacks names such a category. A host answers it with 503, for the client
 * to try again.
 */
export class CategoryAheadError extends BoundaError {
  readonly category: string;

  constructor(category: string) {
    super(
      "SCHEMA_AHEAD",
      `This code neither declares nor retires the personal category "${category}", which newer code may declare: what would forget or record it waits for that code. Deploy that code on every instance; roll forward, never back`,
    );
    this.category = category;
  }
}

export interface CommandAheadErrorArgs {
  /**
   * The name the command was stored under.
   */
  readonly command: string;
  readonly schemaVersion: number;
  /**
   * The schema version this code reads the command's payload up to; `null` when it has no command
   * of that name.
   */
  readonly known: number | null;
}

/**
 * Thrown when a scheduled command, or the dead letter of one, is one newer code scheduled: its
 * payload's schema version is past the one this code knows, or its name is one this code does not
 * declare and the store recorded for newer code, which renamed a command of this code to it or
 * added it after this app started. It goes away once that code runs on every instance; roll
 * forward, never back. The scheduler waits with back-off and never dead-letters it, a retry of the
 * letter fails with it and leaves the letter `failed`, and an export of a person or a tenant fails
 * whole. A host answers it with 503, for the client to try again.
 */
export class CommandAheadError extends BoundaError {
  readonly command: string;
  readonly schemaVersion: number;
  readonly known: number | null;

  constructor({ command, schemaVersion, known }: CommandAheadErrorArgs) {
    const knows =
      known === null
        ? `this code has no command "${command}"`
        : `this code reads it up to schema version ${known}`;
    super(
      "SCHEMA_AHEAD",
      `Command "${command}" was scheduled with schema version ${schemaVersion} by newer code, and ${knows}. Deploy that code on every instance; roll forward, never back`,
    );
    this.command = command;
    this.schemaVersion = schemaVersion;
    this.known = known;
  }
}

export interface ForgetLedgerEntryAheadErrorArgs {
  /**
   * The id of the entry, as the forget ledger keeps it; `null` for an entry given to `forgetAgain`
   * that names none.
   */
  readonly eventId: string | null;
  /**
   * The field this code does not know, or `restriction.type` for a change of restrictions of a type
   * it does not know.
   */
  readonly field: string;
  /**
   * That type, for `restriction.type`; `null` for any other field.
   */
  readonly type: string | null;
}

/**
 * Thrown when a forget ledger's entry records what only newer code knows: a field this code does
 * not know, as a kind of entry added since, or a change of restrictions of a type it does not know.
 * Nothing of the entry is applied, since read as a forgetting it would forget the person as a
 * whole. It goes away once that code runs on every instance; roll forward, never back. The
 * reconciliation leaves the entry for that code, applies the rest and counts it as waiting, and
 * `freezeTenant` rejects with it while it waits; `applyAgain` and `forgetAgain` reject with it
 * before applying any entry, and a lift of the person's restrictions, asked or announced, waits with
 * it while the ledger holds such an entry of them. A host answers it with 503, for the client to
 * try again.
 */
export class ForgetLedgerEntryAheadError extends BoundaError {
  readonly eventId: string | null;
  readonly field: string;
  readonly type: string | null;

  constructor({ eventId, field, type }: ForgetLedgerEntryAheadErrorArgs) {
    const records =
      type === null
        ? `the field ${JSON.stringify(field)}`
        : `a change of restrictions of type ${JSON.stringify(type)}`;
    const entry = eventId === null ? "An entry" : `The forget ledger's entry ${eventId}`;
    super(
      "SCHEMA_AHEAD",
      `${entry} records ${records}, which this code does not know: newer code wrote it, and only that code applies it. Deploy that code on every instance; roll forward, never back`,
    );
    this.eventId = eventId;
    this.field = field;
    this.type = type;
  }
}

/**
 * Thrown when a command handler returns events that do not fit whether its aggregate exists: an
 * aggregate one of whose events exports `begin` starts with such an event, and an event that only
 * exports `begin` cannot go on an aggregate that exists. A bug in the handler, not a refusal:
 * nothing is stored, and a reaction that dispatched the command is never retried for it.
 */
export class CreationOrderError extends BoundaError {
  constructor(message: string) {
    super("CREATION_ORDER", message);
  }
}

/**
 * Thrown when a reactive chain exceeds the configured `maxChainDepth`.
 */
export class ChainDepthExceededError extends BoundaError {
  readonly depth: number;
  readonly maxDepth: number;

  constructor(depth: number, maxDepth: number) {
    super("CHAIN_DEPTH_EXCEEDED", `Reactive chain reached depth ${depth}, maximum is ${maxDepth}`);
    this.depth = depth;
    this.maxDepth = maxDepth;
  }
}

export interface SealedElsewhereErrorArgs {
  /**
   * The record the value was read from: `event e-1 (OrderPlaced of order:o-1)`,
   * `a row of read model customers`.
   */
  readonly record: string;
  /**
   * The field of it that holds the value, or what keeps it in a record without fields.
   */
  readonly field: string;
}

/**
 * Thrown when a sealed value does not open where it is stored: it was sealed for another record,
 * field or person and copied there, or what the store keeps of it changed since. A value opens only
 * in the place it was sealed in, for the person it was sealed for, so whoever writes to the database
 * without the app's keys cannot have the app open one for them. Nothing of the record is handed out.
 * Bounda never moves a value so: something else wrote to the database, and the record reads again
 * once it is put back as it was, from a backup; a read model's rows, once it is rebuilt.
 */
export class SealedElsewhereError extends BoundaError {
  readonly record: string;
  readonly field: string;

  constructor({ record, field }: SealedElsewhereErrorArgs, options?: ErrorOptions) {
    super(
      "SEALED_ELSEWHERE",
      `The sealed value in "${field}" of ${record} does not open there: it was sealed for another record, field or person, or was altered since. Put the record back from a backup, or rebuild the read model that holds it`,
      options,
    );
    this.record = record;
    this.field = field;
  }
}

/**
 * Thrown in an app from `createTestApp` when a snapshot does not stand for its stream: the state
 * folded from it differs from the one folded from the first event, or the state cannot be
 * serialized. Any other app logs it, drops the snapshot and folds the stream from the start.
 */
export class SnapshotError extends BoundaError {
  constructor(message: string, options?: ErrorOptions) {
    super("SNAPSHOT_FAILED", message, options);
  }
}

/**
 * Thrown by a rebuild that another rebuild of the same read model has taken over. Only the most
 * recent rebuild writes: the older one stops at its next step and leaves its work to the newer.
 */
export class RebuildSupersededError extends BoundaError {
  readonly readModel: string;

  constructor(readModel: string) {
    super(
      "REBUILD_SUPERSEDED",
      `Another rebuild of read model "${readModel}" took over; this one stopped without writing`,
    );
    this.readModel = readModel;
  }
}

const RESTORING_MESSAGES = {
  restored: (readModel: string) =>
    `Read model "${readModel}" was restored from another moment than the stream, and serves once it is projected back to where it stood`,
  redacted: (readModel: string) =>
    `Read model "${readModel}" is rebuilt for a redaction whose scrub settled while this code was not serving it, and serves once the rebuild is done`,
  sealed: (readModel: string) =>
    `Read model "${readModel}" is rebuilt for personal data the backfill sealed for good, and serves once the rebuild is done`,
  unsourced: (readModel: string) =>
    `Read model "${readModel}" holds rows from before a column or an event's field was marked personal, or from before Bounda 0.9.0, which do not say whom they were copied from, and serves once it is rebuilt`,
  replaced: (readModel: string) =>
    `Read model "${readModel}" had its table replaced while it was read, by a rebuild or a restore, and serves the next read`,
};

/**
 * Thrown by a query or export of a read model whose database of its own was restored from another
 * moment than the stream: it stands behind where it was, or held what a copy of the stream it no
 * longer matches wrote, and is projected again until it is back. Or, with `reason` `"redacted"`,
 * of one rebuilt for a redaction whose scrub settled while its code was not serving it, which may
 * hold what the redaction took away until the rebuild is done; with `"sealed"`, of one rebuilt
 * since the personal data backfill sealed for good what a person forgotten before the field was
 * marked had in an event it projects, which it may hold in the clear until then; with
 * `"unsourced"`, of one rebuilt since its rows, from before a column or an event's field was marked
 * personal or from before 0.9.0, do not say whom they were copied from, and may show someone
 * forgotten; with
 * `"replaced"`, of one whose table another took the place of while it was read, a rebuild's or a
 * restored copy's, so the read may have read one gone since. Nothing read from it is handed out.
 * Transient: the same query succeeds once the read model has caught up or been rebuilt.
 */
export class ReadModelRestoringError extends BoundaError {
  readonly readModel: string;

  constructor(
    readModel: string,
    reason: "restored" | "redacted" | "sealed" | "unsourced" | "replaced" = "restored",
  ) {
    super("READ_MODEL_RESTORING", RESTORING_MESSAGES[reason](readModel));
    this.readModel = readModel;
  }
}

/**
 * Thrown by every call to an app whose tenant was forgotten with `forgetTenant`: the tenant's key
 * is destroyed, so nothing personal of it opens anywhere, and the app serves nothing more. Only the
 * notices to the recipients of the tenant's data still go out, in the background. Terminal: no
 * retry makes the tenant come back.
 */
export class TenantForgottenError extends BoundaError {
  readonly tenant: string;
  /**
   * When the tenant was forgotten, as an ISO timestamp.
   */
  readonly forgottenAt: string;

  constructor(tenant: string, forgottenAt: string) {
    super("TENANT_FORGOTTEN", `Tenant ${tenant} was forgotten at ${forgottenAt}`);
    this.tenant = tenant;
    this.forgottenAt = forgottenAt;
  }
}

/**
 * Thrown by every write to a tenant frozen with `freezeTenant`, on any instance, however long ago
 * it last read the tenant: the database refuses it, and nothing of it is kept. Reads go on. Retry
 * once `unfreezeTenant` lifted the freeze.
 */
export class TenantFrozenError extends BoundaError {
  readonly tenant: string;
  /**
   * When the tenant was frozen, as an ISO timestamp.
   */
  readonly frozenAt: string;

  constructor(tenant: string, frozenAt: string) {
    super("TENANT_FROZEN", `Tenant ${tenant} is frozen since ${frozenAt}: it takes no write`);
    this.tenant = tenant;
    this.frozenAt = frozenAt;
  }
}
