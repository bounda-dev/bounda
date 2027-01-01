import type {
  DeadLetterErrorType,
  NewDeadLetter,
} from "../../adapter/storage/dead-letter-store.ts";
import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ClaimedCommand, ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { ResolvedConfig, ResolvedRetryConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  ForgetLedgerTimeoutError,
  ForgetLedgerUnavailableError,
  NotFoundError,
  ScheduledClaimLostError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { UnrestrictAccess } from "../../modules/audit.ts";
import { SCHEDULED_COMMAND_FAILED_EVENT } from "../../modules/bounda-events.ts";
import { storedAggregateType, typeOfStored } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import {
  type CommandPipeline,
  RETRY_RESTRICTED_COMMAND,
  scheduledCommandId,
} from "../command/pipeline.ts";
import {
  type StoredCommands,
  scheduledCommandOf,
  upcastCommand,
} from "../command/stored-commands.ts";
import type { RestrictedRetries } from "../dead-letters/restricted.ts";
import type { DeadLetterRetention } from "../dead-letters/retention.ts";
import type { SubscriberFailureRetention } from "../dispatch/failure-retention.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { type EventReading, eventReadings } from "../events/event-readings.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { PersonalDataBackfill } from "../personal-data/backfill.ts";
import type { CategoryNames } from "../personal-data/categories.ts";
import { movedInCommand } from "../personal-data/command-shapes.ts";
import { openCommandPayload } from "../personal-data/commands.ts";
import { sealError } from "../personal-data/errors.ts";
import { openedUnder } from "../personal-data/event-store.ts";
import { personOfEventNow } from "../personal-data/fresh-marks.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { commandPlaces, letterPlaces } from "../personal-data/places.ts";
import type { ForgetLedgerReconciliation } from "../personal-data/reconciliation.ts";
import { REDACTION_SCRUB_COMMAND, type RedactionScrubPayload } from "../personal-data/redaction.ts";
import { restrictedPersonOf } from "../personal-data/refusal.ts";
import type { PersonalDataReseal } from "../personal-data/reseal.ts";
import {
  LIFT_RESTRICTION_COMMAND,
  type LiftRestrictionPayload,
  liftAnnounced,
} from "../personal-data/restriction.ts";
import type { RetentionSweep } from "../personal-data/retention.ts";
import type { KeyRotation } from "../personal-data/rotation.ts";
import type { DelayedPolicies } from "../policy/delayed.ts";
import { PROCESS_DEADLINE_COMMAND, type ProcessDeadlinePayload } from "../process/deadlines.ts";
import type { ProcessDeadlines } from "../process/deliver-deadline.ts";
import { PROCESSES_SUBSCRIBER } from "../process/runner.ts";
import type { StrandedReadModels } from "../read-model/stranded-read-models.ts";
import type { CurrentAddressFunction } from "../recipients/build.ts";
import type { RecipientCatchUp } from "../recipients/notices.ts";
import { createMutex } from "../shared/mutex.ts";
import { metNewerCode } from "../shared/newer-code.ts";
import type { Restored, RestoreWatch } from "../shared/restores.ts";
import {
  classifyFailure,
  errorIdentity,
  errorLabel,
  retryDelayMs,
  thrownValue,
} from "../shared/retry.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { metRestore } from "../shared/uncounted.ts";
import type { WorkWaits } from "../shared/work-vouch.ts";
import { appendSystemEvent, type ScheduledCommandFailedPayload } from "../system-events.ts";
import {
  ATTRIBUTES,
  actorAttribute,
  deadLettered,
  type TracerFunction,
  traced,
} from "../telemetry.ts";
import { commitWork, type UnitOfWork } from "../unit-of-work/unit-of-work.ts";

export interface ScheduledCommandWorker {
  start(): void;
  stop(): Promise<void>;
  /**
   * Resolves to how many entries it claimed, those it deferred included, persons it forgot for
   * the retention or again from the forget ledger, keys it rewrapped, resolved dead letters it
   * purged, and events and records the backfill of personal data walked past or resealed.
   */
  runOnce(): Promise<number>;
  /**
   * Outlasts the slowest handler timeout. A run renews its claim before each rerun after a
   * conflict, so the lease covers one run, not a batch; the store has no time limit, so a run can
   * still outlive it.
   */
  readonly leaseMs: number;
  /**
   * How many due deadlines and restricted retries wait for the reactive runners to catch up.
   */
  waitingDeadlines(): number;
  /**
   * Starts every background job over from what the database holds, as after a restore, between
   * passes; `first` also clears the holds the copy brought back, and `reconciled` leaves alone
   * the reconciliation that found it. Resolves whether it started them over: a restore this
   * worker's own pass handled already is left, and `null` only waits for the pass or the restart
   * under way. Never rejects.
   */
  restored(found: Restored | null, options?: { readonly reconciled?: boolean }): Promise<boolean>;
}

export interface CreateScheduledCommandWorkerArgs {
  readonly storage: AppStorage;
  // Whether the runs wait: a run that finds it so does nothing.
  readonly paused?: () => boolean;
  readonly aggregates: AggregatesRuntime;
  /**
   * What a scheduled command stored under a former name, or in an older schema version, runs as.
   */
  readonly storedCommands: StoredCommands;
  readonly pipeline: CommandPipeline;
  readonly processes: ProcessDeadlines;
  readonly delayedPolicies: DelayedPolicies;
  readonly restrictedRetries: RestrictedRetries;
  /**
   * Swept on every pass; absent without `runtime.personalData.retention`.
   */
  readonly retention?: RetentionSweep | undefined;
  /**
   * Swept on every pass; absent without `runtime.deadLetters.retention`.
   */
  readonly letterRetention?: DeadLetterRetention | undefined;
  /**
   * Swept on every pass.
   */
  readonly failureRetention?: SubscriberFailureRetention | undefined;
  /**
   * Swept on every pass; absent without `runtime.personalData.keyWrapper`.
   */
  readonly rotation?: KeyRotation | undefined;
  /**
   * Swept on every pass; absent without `runtime.personalData.keyWrapper`.
   */
  readonly reseal?: PersonalDataReseal | undefined;
  /**
   * Swept on every pass, which reconciles only when one is due; absent without
   * `runtime.personalData.forgetLedger`.
   */
  readonly reconciliation?: ForgetLedgerReconciliation | undefined;
  /**
   * Where the restrictions asked are read, which the lift of an announced one commits first.
   */
  readonly intentions: Pick<ForgetIntentions, "asked">;
  // The app's categories: a change the lift commits first that names another waits for newer code.
  readonly categories: CategoryNames;
  // The key a port goes by now, of any it had: the recipients a lift tells are addressed by it.
  readonly addressOf: CurrentAddressFunction;
  /**
   * Where the lift of an announced restriction is recorded once it committed.
   */
  readonly recordAccess: RecordAccess;
  /**
   * Swept on every pass; absent when no schema marks personal data.
   */
  readonly backfill?: PersonalDataBackfill | undefined;
  /**
   * Tells each recipient declared late what was recorded before it.
   */
  readonly recipientCatchUp?: RecipientCatchUp | undefined;
  /**
   * Swept on every pass: drops the tables a forgetting no longer reaches.
   */
  readonly stranded?: Pick<StrandedReadModels, "sweep"> | undefined;
  /**
   * What settles the entry a redaction leaves for the read models, once they all passed it and
   * those it reached were rebuilt.
   */
  readonly redactionScrubs?: RedactionScrubs | undefined;
  /**
   * Checked on every pass: a database found gone back to an earlier copy has every background
   * job start over from what it holds, the attempts the jobs counted with it.
   */
  readonly restores?: RestoreWatch | undefined;
  /**
   * Called as a restore is handled, for what else counted attempts in this instance.
   */
  readonly onRestored?: ((found: Restored) => Promise<void>) | undefined;
  /**
   * What the work of a pass waits for, and the restore any check of this instance found that is not
   * handled yet.
   */
  readonly restoring?: (WorkWaits & { outstanding(): Restored | null }) | undefined;
  /**
   * The reactive subscribers the dispatcher runs, by name: what a deadline and a restricted
   * retry wait for before they run.
   */
  readonly reactive: readonly string[];
  /**
   * Where one of them stands, as the dispatcher's lag says, so one resting behind events it does
   * not handle holds nothing up.
   */
  readonly standing: (subscriber: string) => Promise<number>;
  readonly config: ResolvedConfig;
  readonly tracer: TracerFunction;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

/**
 * How the worker settles a redaction's scrub entry.
 */
export interface RedactionScrubs {
  /**
   * Moves the read models toward the redaction: `ready` once each holding personal fields, and
   * each rebuild of one under way, is past it, and each projecting an event type it reached was
   * rebuilt from after it, and so are those of other code still serving them; `progressed` when
   * this call ran a slice of a rebuild toward that; `waiting` otherwise.
   */
  advance(payload: RedactionScrubPayload): Promise<"ready" | "progressed" | "waiting">;
  // `false`, settling nothing, when code that has yet to pass the redaction came back to serve its
  // read models since `advance` resolved `ready`.
  settle(entry: ScheduledCommand): Promise<boolean>;
  // Each pass: tells code serving other read models that this code still serves its own, which
  // their scrubs wait for, and rebuilds a slice of one a scrub settled meanwhile left behind.
  // Resolves whether such a rebuild wrote since the last pass, a read's slice included.
  serve(): Promise<boolean>;
}

export interface CreateScheduledCommandWorkerFunction {
  (args: CreateScheduledCommandWorkerArgs): ScheduledCommandWorker;
}

const CLAIM_LIMIT = 50;

/**
 * How often a worker that runs a pass purges the expired idempotency keys.
 */
export const IDEMPOTENCY_PURGE_INTERVAL_MS = 60_000;

/**
 * A renewal before a rerun that failed in the store: the store's failure, not the run's, so it is
 * neither retried nor dead-lettered as one.
 */
class RenewFailed extends Error {
  constructor(cause: unknown) {
    super(undefined, { cause });
  }
}

// Ends the commit that files a letter whose person the sets the store holds no longer name.
class MarksMoved extends Error {}

/**
 * Rounds a due deadline, or a restricted retry, waits for the reactive runners to catch up before
 * it runs anyway.
 */
export const DEADLINE_WAIT_ROUNDS = 10;

interface DeadlineWait {
  readonly head: number;
  readonly rounds: number;
}

/**
 * Runs scheduled commands, process deadlines and delayed policy runs, each claimed under a lease.
 * A run and the settling of its claim are one unit of work: what the run wrote and the claim's
 * completion land together, so a crash between them cannot run the command twice, a run whose
 * claim another instance took over writes nothing, and a give-up writes its dead letter with the
 * claim's failure. A deadline first waits for the process runner, so an event that cancels it is
 * seen first; this is best effort, since the aggregates still check what it sends. Deadline
 * entries are never removed here: the process runner writes what comes next, so a crash in between
 * leaves the entry to its lease instead of losing it. The entry `unrestrict` schedules retries the
 * dead letters the restriction caused, after the same wait, so the runners have refused what they
 * were going to; its letters are retried one by one, each in its own transaction, so a crash
 * leaves the entry to its lease and the next run finds the rest still `failed`. Every
 * `IDEMPOTENCY_PURGE_INTERVAL_MS` a pass also purges the idempotency keys that expired. Every pass
 * sweeps the retention, unless a list it could not read holds it: its read is one an index
 * answers, as `nextDueAt` is, so a host woken for a person's deadline forgets them in that pass.
 * The rotation of the key wrapper rewraps a batch of keys on every pass the same way, and the forget
 * ledger is reconciled again when the one the start ran failed, when an entry it left for being
 * young comes of age, and every `reconcileEvery`. The retention of dead letters purges the resolved
 * ones on every pass the same way, and the backfill seals a batch of what was written before the
 * marks of now.
 */
export const createScheduledCommandWorker: CreateScheduledCommandWorkerFunction = ({
  storage,
  paused,
  aggregates,
  storedCommands,
  pipeline,
  processes,
  delayedPolicies,
  restrictedRetries,
  retention,
  letterRetention,
  failureRetention,
  rotation,
  reseal,
  reconciliation,
  intentions,
  categories,
  addressOf,
  backfill,
  recipientCatchUp,
  stranded,
  redactionScrubs,
  restores,
  onRestored,
  restoring,
  reactive,
  standing,
  config,
  tracer,
  ids,
  clock,
  logger,
  recordAccess,
}) => {
  const mutex = createMutex();
  let cancelWait: (() => void) | undefined;
  let running = false;
  const timeoutMs = Math.max(
    ...[config.runtime, ...Object.values(config.runtime.overrides)].flatMap((runtime) => [
      runtime.commands.timeoutMs,
      runtime.policies.timeoutMs,
      runtime.processes.handlerTimeoutMs,
    ]),
  );
  const leaseMs = timeoutMs * 2;
  // An entry of a batch starts only this soon after the claim, so the entries behind it still hold
  // theirs when it ends, store time included, and go back unrun without an attempt instead of
  // lapsing into another worker's claim, which counts one.
  const startWithinMs = timeoutMs / 2;

  const waits = new Map<string, DeadlineWait>();
  let purgedAt = Number.NEGATIVE_INFINITY;

  const purgeExpiredKeys = async (now: Date): Promise<void> => {
    if (now.getTime() - purgedAt < IDEMPOTENCY_PURGE_INTERVAL_MS) return;
    purgedAt = now.getTime();
    try {
      const purged = await storage.idempotencyStore.purge({ now });
      if (purged > 0) logger.debug("expired idempotency keys purged", { purged });
    } catch (error) {
      logger.error("expired idempotency keys could not be purged", { error });
    }
  };

  const isDeadline = (entry: ScheduledCommand): boolean =>
    entry.command.type === PROCESS_DEADLINE_COMMAND;

  const deadlineOf = (entry: ScheduledCommand): ProcessDeadlinePayload =>
    entry.command.payload as ProcessDeadlinePayload;

  const isRestrictedRetry = (entry: ScheduledCommand): boolean =>
    entry.command.type === RETRY_RESTRICTED_COMMAND;

  const isRestrictionLift = (entry: ScheduledCommand): boolean =>
    entry.command.type === LIFT_RESTRICTION_COMMAND;

  const isRedactionScrub = (entry: ScheduledCommand): boolean =>
    entry.command.type === REDACTION_SCRUB_COMMAND;

  // A redaction's entry is completed once every read model wrote over the old values it kept,
  // which then go with it; until then it is handed back, never counting an attempt: due at once
  // after a slice of a rebuild, so the next pass runs the next one, or a poll later.
  const settleScrub = async (entry: ClaimedCommand): Promise<void> => {
    let delayMs = config.runtime.dispatcher.pollIntervalMs;
    try {
      const step = await redactionScrubs?.advance(entry.command.payload as RedactionScrubPayload);
      if (step === "ready" && (await redactionScrubs?.settle(entry))) {
        await storage.scheduler.complete(entry);
        return;
      }
      if (step === "progressed") delayMs = 0;
    } catch (error) {
      logger.error("a redaction could not be settled; the worker tries again", {
        dedupeKey: entry.dedupeKey,
        error,
      });
    }
    await storage.scheduler.defer({
      claim: entry,
      executeAt: new Date(clock.now().getTime() + delayMs),
    });
  };

  // A deadline waits for the process runner; a restricted retry for every runner, since any of
  // them may still have a refusal to write.
  const runnersOf = (entry: ScheduledCommand): readonly string[] => {
    if (isDeadline(entry)) return reactive.filter((name) => name === PROCESSES_SUBSCRIBER);
    return isRestrictedRetry(entry) ? reactive : [];
  };

  // By any name the command had: one scheduled before a rename runs as the command it became.
  const aggregateOf = (entry: ScheduledCommand): string | undefined =>
    aggregates.commandLineage.get(entry.command.type)?.aggregate.name;

  // What telemetry and logs name an entry by: its command's current name, else as stored.
  const nameOf = (entry: ScheduledCommand): string =>
    aggregates.commandLineage.get(entry.command.type)?.command.type ?? entry.command.type;

  const retryOf = (entry: ScheduledCommand): ResolvedRetryConfig => {
    if (delayedPolicies.isDelayedPolicy(entry)) return delayedPolicies.retryOf(entry);
    if (isDeadline(entry)) return processes.retryOf(deadlineOf(entry).process);
    const aggregate = aggregateOf(entry);
    return aggregate === undefined
      ? config.runtime.policies.retry
      : config.forAggregate(aggregate).policies.retry;
  };

  const renew = async (entry: ClaimedCommand): Promise<void> => {
    try {
      await storage.scheduler.renew({ claim: entry, now: clock.now() });
    } catch (error) {
      throw error instanceof ScheduledClaimLostError ? error : new RenewFailed(error);
    }
  };

  const settled = (
    entry: ClaimedCommand,
    work: (unit: UnitOfWork) => Promise<void>,
  ): Promise<void> =>
    commitWork({
      storage,
      concurrencyRetries: config.runtime.commands.concurrencyRetries,
      work,
      beforeRerun: () => renew(entry),
    });

  const recordFailure = async (
    unit: UnitOfWork,
    entry: ScheduledCommand,
    error: unknown,
    attempts: number,
  ): Promise<void> => {
    const aggregateType = aggregateOf(entry);
    if (aggregateType === undefined) return;
    await appendSystemEvent({
      eventStore: unit.eventStore,
      categories: null,
      ids,
      clock,
      aggregateType,
      aggregateId: entry.command.aggregateId,
      type: SCHEDULED_COMMAND_FAILED_EVENT,
      payload: {
        commandType: nameOf(entry),
        ...errorIdentity(error),
        attempts,
      } satisfies ScheduledCommandFailedPayload,
      context: entry.context,
    });
  };

  // Whom the entry's work names: the person of the event a delayed policy ran on, as its handler
  // read it and the sets `eventStore` holds name it, or the one the payload was sealed for.
  const personOf = async (
    entry: ScheduledCommand,
    event: StoredEvent | undefined,
    error: unknown,
    eventStore: Pick<EventStore, "marksOf" | "types" | "lineageNames">,
  ): Promise<string | null> => {
    const refused = restrictedPersonOf(error);
    if (refused !== null) return refused;
    if (!delayedPolicies.isDelayedPolicy(entry)) return entry.persons?.[0]?.person ?? null;
    return event === undefined ? null : personOfEventNow({ eventStore, aggregates, event });
  };

  const letterOf = async (
    entry: ScheduledCommand,
    error: unknown,
    attempts: number,
    reason: DeadLetterErrorType,
    event: StoredEvent | undefined,
  ): Promise<NewDeadLetter> => {
    const id = ids.next();
    const person = await personOf(entry, event, error, storage.eventStore);
    // A scheduled command's payload needs nothing here: a forget cancels the command, so this run
    // has lost its claim and files no letter.
    const sealed = await sealError({
      error,
      person,
      keys: storage.personalKeys,
      read: event === undefined ? [] : openedUnder(event),
      places: letterPlaces({ id, person }),
    });
    const now = clock.now().toISOString();
    if (delayedPolicies.isDelayedPolicy(entry)) {
      const payload = delayedPolicies.payloadOf(entry);
      return {
        id,
        kind: "policy",
        handler: payload.policy,
        eventId: payload.eventId,
        // Under its current name: the payload names it as it was when the run was scheduled.
        eventType: typeOfStored({
          aggregates,
          aggregateType: payload.aggregateType,
          type: payload.eventType,
        }),
        aggregateType: payload.aggregateType,
        aggregateId: entry.command.aggregateId,
        person,
        errorType: reason,
        ...sealed,
        attempts,
        firstFailedAt: now,
        lastFailedAt: now,
      };
    }
    return {
      id,
      kind: "scheduled",
      handler: entry.command.type,
      eventId: entry.dedupeKey,
      eventType: entry.command.type,
      aggregateType: storedAggregateType(aggregates, aggregateOf(entry) ?? ""),
      aggregateId: entry.command.aggregateId,
      person,
      errorType: reason,
      ...sealed,
      attempts,
      firstFailedAt: now,
      lastFailedAt: now,
      payload: entry.command.payload,
      schemaVersion: entry.schemaVersion,
      ...(entry.scheduledAt === undefined ? {} : { scheduledAt: entry.scheduledAt }),
      ...(entry.persons === undefined ? {} : { persons: entry.persons }),
    };
  };

  const dropped = (entry: ScheduledCommand, letter: NewDeadLetter, error: unknown): void => {
    if (letter.kind === "policy") {
      // The letter keeps the policy's identity; what is told names it as it is now.
      const policy = delayedPolicies.policyOf(entry);
      deadLettered({ ...letter, handler: policy });
      logger.warn("policy dead-lettered", {
        policy,
        eventId: letter.eventId,
        letterId: letter.id,
        errorType: letter.errorType,
        attempts: letter.attempts,
        error,
      });
      return;
    }
    deadLettered({ ...letter, handler: nameOf(entry) });
    logger.warn("scheduled command dropped", {
      command: nameOf(entry),
      dedupeKey: entry.dedupeKey,
      letterId: letter.id,
      reason: letter.errorType,
      attempts: letter.attempts,
      error,
    });
  };

  const giveUp = async (
    entry: ClaimedCommand,
    error: unknown,
    attempts: number,
    reason: DeadLetterErrorType,
    event: StoredEvent | undefined,
  ): Promise<void> => {
    if (isDeadline(entry)) {
      await processes.failDeadline({
        payload: deadlineOf(entry),
        error,
        attempts,
        errorType: reason,
        settle: (unit) => deferToItsTime(entry, unit),
      });
      return;
    }
    // The runtime's own entry gets no letter: the person's letters are still there, `failed`,
    // for an operator to retry, or for the next lift.
    if (isRestrictionLift(entry)) {
      await storage.scheduler.fail({ claim: entry, error: errorLabel(errorIdentity(error)) });
      logger.error("an announced restriction lift could not run; lift it with unrestrict", {
        personId: entry.command.aggregateId,
        attempts,
        error,
      });
      return;
    }
    if (isRestrictedRetry(entry)) {
      await storage.scheduler.fail({ claim: entry, error: errorLabel(errorIdentity(error)) });
      logger.error("restricted dead letters could not be retried; retry them by hand", {
        personId: entry.command.aggregateId,
        attempts,
        error,
      });
      return;
    }
    dropped(entry, await fileLetter(entry, error, attempts, reason, event), error);
  };

  // The letter is sealed for whom the sets the store holds name, read before it; the transaction
  // that files it runs one at a time with the one a walk records its sets sealed in, so it reads
  // them again, and a letter whose person they no longer name is sealed again.
  const fileLetter = async (
    entry: ClaimedCommand,
    error: unknown,
    attempts: number,
    reason: DeadLetterErrorType,
    event: StoredEvent | undefined,
  ): Promise<NewDeadLetter> => {
    for (;;) {
      const letter = await letterOf(entry, error, attempts, reason, event);
      try {
        await settled(entry, async (unit) => {
          if (!delayedPolicies.isDelayedPolicy(entry))
            await recordFailure(unit, entry, error, attempts);
          await unit.deadLetterStore.add(letter);
          await unit.scheduler.fail({ claim: entry, error: errorLabel(letter) });
          unit.atCommit(async (transaction) => {
            const person = await personOf(entry, event, error, transaction.eventStore);
            if (person !== letter.person) throw new MarksMoved();
          });
        });
        return letter;
      } catch (thrown) {
        if (!(thrown instanceof MarksMoved)) throw thrown;
        await renew(entry);
      }
    }
  };

  const run = (
    entry: ClaimedCommand,
    unit: UnitOfWork,
    event: StoredEvent | undefined,
  ): Promise<void> =>
    traced({
      tracer,
      errorText: config.runtime.telemetry.errorText,
      name: `bounda.scheduled ${nameOf(entry)}`,
      attributes: {
        [ATTRIBUTES.commandType]: nameOf(entry),
        [ATTRIBUTES.aggregateId]: entry.command.aggregateId,
        [ATTRIBUTES.correlationId]: entry.context.correlationId,
        [ATTRIBUTES.attempt]: entry.attempts + 1,
        ...actorAttribute(entry.context.actor),
      },
      run: async () => {
        if (delayedPolicies.isDelayedPolicy(entry)) {
          await delayedPolicies.run(entry, event, unit);
        } else if (isDeadline(entry)) {
          await processes.handleDeadline({
            payload: deadlineOf(entry),
            within: unit,
          });
        } else if (isRestrictionLift(entry)) {
          const lifted: NonNullable<UnrestrictAccess["detail"]>[] = [];
          await liftAnnounced({
            storage,
            ids,
            clock,
            logger,
            concurrencyRetries: config.runtime.commands.concurrencyRetries,
            categories,
            intentions,
            addressOf,
            personId: entry.command.aggregateId,
            payload: entry.command.payload as LiftRestrictionPayload,
            context: entry.context,
            held: entry.dedupeKey,
            report: {
              changing: () => undefined,
              changed: (detail) => {
                lifted.push(detail);
              },
            },
          });
          // Work of the runtime: a record the hook fails to take is logged, and the lift stands.
          for (const detail of lifted) {
            if (detail.eventId === null) continue;
            await recordAccess({
              operation: "unrestrict",
              detail,
              actor: entry.context.actor,
              persons: [],
              personCount: 1,
              outcome: "ok",
              error: undefined,
            }).catch(() => undefined);
          }
        } else if (isRestrictedRetry(entry)) {
          await restrictedRetries.retryAll({
            personId: entry.command.aggregateId,
            unit,
            beforeEach: () => renew(entry),
            actor: entry.context.actor,
          });
        } else {
          const stored = scheduledCommandOf(entry);
          const of = await storedCommands.of(stored);
          if (of === undefined) {
            throw runtimeText(new NotFoundError(`Unknown command "${entry.command.type}"`));
          }
          const { payload, forgotten, opened, envelopes } = await openCommandPayload({
            payload: entry.command.payload,
            places: commandPlaces(stored),
            keys: storage.personalKeys,
          });
          // Its person was forgotten since the seal. A forget that cancelled the command leaves
          // this claim lost, so the run writes nothing; one that missed it, stored under a key the
          // forget removed after the seal read it, has it dropped here, never run.
          if (forgotten) {
            logger.warn("scheduled command dropped: its person was forgotten", {
              command: of.command.type,
              dedupeKey: entry.dedupeKey,
            });
            return;
          }
          await pipeline.dispatchUnattended({
            type: of.command.type,
            payload: upcastCommand({ of, stored, payload }),
            opened,
            moved: movedInCommand({ of, stored, payload, envelopes }),
            context: entry.context,
            commandId: scheduledCommandId(entry.dedupeKey),
            within: unit,
          });
        }
      },
    });

  const deferToItsTime = (
    entry: ClaimedCommand,
    { scheduler }: Pick<UnitOfWork, "scheduler">,
  ): Promise<void> => scheduler.defer({ claim: entry, executeAt: new Date(entry.executeAt) });

  const deferUncounted = async (entry: ClaimedCommand): Promise<Date> => {
    const executeAt = new Date(
      clock.now().getTime() + config.runtime.dispatcher.backoff.baseDelayMs,
    );
    await storage.scheduler.defer({ claim: entry, executeAt });
    return executeAt;
  };

  const waitUncounted = async (
    entry: ClaimedCommand,
    message: string,
    error: unknown,
    fields: Readonly<Record<string, unknown>> = {},
  ): Promise<void> => {
    const executeAt = await deferUncounted(entry);
    logger.warn(message, {
      command: nameOf(entry),
      dedupeKey: entry.dedupeKey,
      ...fields,
      executeAt: executeAt.toISOString(),
      error,
    });
  };

  // Resolves to whether the entry is a lift whose read of the forget ledger ran out of time.
  const execute = async (entry: ClaimedCommand): Promise<boolean> => {
    // A give-up names the person the handler was given, whatever a forget did since.
    let reading: EventReading | undefined;
    try {
      const event = delayedPolicies.isDelayedPolicy(entry)
        ? await delayedPolicies.eventOf(entry)
        : undefined;
      // Settled before the run stages anything, so a run that schedules or cancels its own key in
      // the unit does not make the claim look lost; a lift, which commits on its own, leaves it.
      reading = event && eventReadings({ aggregates, storage, event });
      await settled(entry, async (unit) => {
        if (isDeadline(entry)) await deferToItsTime(entry, unit);
        else await unit.scheduler.complete(entry);
        await run(entry, unit, await reading?.next());
      });
      return false;
    } catch (error) {
      if (error instanceof ScheduledClaimLostError || error instanceof RenewFailed) throw error;
      if (isDeadline(entry) && processes.lostRace(deadlineOf(entry), error)) {
        await deferToItsTime(entry, storage);
        return false;
      }
      // It met what newer code wrote: that code runs it, so it waits without counting an attempt
      // and is never given up for it.
      if (metNewerCode(error)) {
        await waitUncounted(
          entry,
          "scheduled command waits for code that knows what newer code wrote",
          error,
        );
        return false;
      }
      if (metRestore(error)) {
        await waitUncounted(
          entry,
          "scheduled command waits for the forget ledger to be reconciled with the restored database",
          error,
        );
        return false;
      }
      // A lift waits so for the forget ledger's stores: one that does not answer may hold a change
      // of the person to commit first, as of any person, and a lift given up is redone only by hand.
      const thrown = thrownValue(error);
      if (isRestrictionLift(entry) && thrown instanceof ForgetLedgerUnavailableError) {
        await waitUncounted(
          entry,
          "an announced restriction lift waits for the forget ledger to answer",
          error,
          { personId: entry.command.aggregateId },
        );
        return thrown.cause instanceof ForgetLedgerTimeoutError;
      }
      const attempts = entry.attempts + 1;
      const kind = classifyFailure(error);
      const retry = retryOf(entry);
      if (kind === "retriable" && retry.strategy !== "none" && attempts < retry.maxAttempts) {
        const retryAt = new Date(
          clock.now().getTime() + retryDelayMs({ retry, attempt: attempts }),
        );
        await storage.scheduler.fail({
          claim: entry,
          error: errorLabel(errorIdentity(error)),
          retryAt,
        });
        logger.warn("scheduled command failed; rescheduled", {
          command: nameOf(entry),
          attempts,
          retryAt: retryAt.toISOString(),
          error,
        });
        return false;
      }
      await giveUp(
        entry,
        error,
        attempts,
        kind === "terminal" ? "terminal" : "retriable_exhausted",
        reading?.last(),
      );
      return false;
    }
  };

  const isDeadlineReady = async (
    due: readonly ClaimedCommand[],
  ): Promise<(entry: ClaimedCommand) => boolean> => {
    const runners = [...new Set(due.flatMap(runnersOf))];
    if (runners.length === 0) return () => true;
    const [head, ...positions] = await Promise.all([
      storage.eventStore.lastPosition(),
      ...runners.map((name) => standing(name)),
    ]);
    const positionOf = (entry: ClaimedCommand): number =>
      Math.min(...runnersOf(entry).map((name) => positions[runners.indexOf(name)] ?? 0));
    return (entry) => {
      if (runnersOf(entry).length === 0) return true;
      const wait = waits.get(entry.dedupeKey) ?? { head, rounds: 0 };
      if (positionOf(entry) >= wait.head || wait.rounds >= DEADLINE_WAIT_ROUNDS) {
        waits.delete(entry.dedupeKey);
        return true;
      }
      waits.set(entry.dedupeKey, { head: wait.head, rounds: wait.rounds + 1 });
      return false;
    };
  };

  // Claiming is a write the store runs as one statement; asked first, `nextDueAt` is a read its
  // indexes answer, so a pass that finds nothing due, most of them, writes nothing.
  const claimDue = async (now: Date): Promise<readonly ClaimedCommand[]> => {
    const next = await storage.scheduler.nextDueAt({ leaseMs });
    if (next === null || next.getTime() > now.getTime()) return [];
    return storage.scheduler.claimDue({ now, limit: CLAIM_LIMIT, leaseMs });
  };

  // What `restores.check` found last and was handled: a check shared with the dispatcher gives
  // both the same finding.
  let handled: Restored | null = null;

  // The jobs' holds the copy brought back count failures it undid: the instance that found the
  // restore first clears them, and every one forgets what it knew of the jobs. Each never rejects.
  // `reconciled` when the reconciliation that just ran is what found the restore.
  const restart = async (found: Restored, reconciled = false): Promise<void> => {
    const { first } = found;
    logger.warn("the database went back to an earlier copy; background jobs start over", {
      first,
    });
    purgedAt = Number.NEGATIVE_INFINITY;
    waits.clear();
    // Before the app hears of it: nothing reads the ledger reconciled with what the copy undid.
    const reconciling = reconciled ? undefined : reconciliation?.restored(first);
    await onRestored?.(found);
    letterRetention?.restored();
    failureRetention?.restored();
    await Promise.all([
      retention?.restored(first),
      rotation?.restored(first),
      reseal?.restored(),
      reconciling,
      backfill?.restored(first),
    ]);
  };

  const inPass: WorkWaits["during"] = (pass) =>
    restoring === undefined ? pass() : restoring.during(pass);

  // Claims what is due and runs it; none while a restore waits for the ledger.
  const runDue = async (
    claimedAt: Date,
  ): Promise<{
    readonly claimed: number;
    readonly unreadable: { readonly error: unknown } | undefined;
  }> => {
    const due = restoring?.behind() === true ? [] : await claimDue(claimedAt);
    // The batch is claimed already: an error escaping here would leave every entry to lapse, and
    // each would be charged an attempt it never made. Deadlines wait for the next round instead,
    // and the error ends this one once the rest has run.
    let unreadable: { readonly error: unknown } | undefined;
    const ready = await isDeadlineReady(due).catch((error: unknown) => {
      unreadable = { error };
      return (entry: ClaimedCommand) => runnersOf(entry).length === 0;
    });
    // Once a lift's read of the forget ledger ran out of time, the other lifts of the pass, which
    // read the same stores, wait with it unrun, each read taking that long. A read refused may
    // be one person's alone, so each lift reads its own.
    let unanswered = false;
    for (const entry of due) {
      try {
        const late = clock.now().getTime() - claimedAt.getTime() > startWithinMs;
        if (isRedactionScrub(entry)) await settleScrub(entry);
        else if (unanswered && isRestrictionLift(entry)) await deferUncounted(entry);
        else if (!late && ready(entry)) unanswered = (await execute(entry)) || unanswered;
        else await deferToItsTime(entry, storage);
      } catch (error) {
        if (error instanceof ScheduledClaimLostError) {
          logger.warn("scheduled command no longer holds its claim; this run wrote nothing", {
            command: entry.command.type,
            dedupeKey: entry.dedupeKey,
          });
          continue;
        }
        logger.error("scheduled command could not be settled; its lease will lapse", {
          command: entry.command.type,
          dedupeKey: entry.dedupeKey,
          error: error instanceof RenewFailed ? error.cause : error,
        });
      }
    }
    for (const key of waits.keys()) {
      if (!due.some((entry) => entry.dedupeKey === key)) waits.delete(key);
    }
    return { claimed: due.length, unreadable };
  };

  // Whether the last pass did anything, which may have written no event: a key rewrapped, a hold, a
  // slice of a rebuild.
  let worked = false;

  const runOnce = (): Promise<number> =>
    mutex.run(async () => {
      if (paused?.() === true) return 0;
      const checked = await restores?.check(clock.now(), { active: worked });
      const restored = restoring === undefined ? checked : restoring.outstanding();
      let reconciledAtOnce = 0;
      // Whether this pass declared a restore the ledger tells, which it then settles: one a caller
      // outside the pass declared is settled by that caller once handled.
      let settling = false;
      if (restored !== undefined && restored !== null && restored !== handled) {
        handled = restored;
        await restart(restored);
        // Before anything is claimed: the scheduled commands of whom the copy brought back go
        // with their forgetting.
        reconciledAtOnce = (await reconciliation?.sweep(clock.now())) ?? 0;
        // Handled once reconciled, as when found outside a pass: what the pass does next, a
        // retention's forgetting among it, comes after.
        await restores?.settled();
      }
      // Before anything this pass writes, so the reconciliation compares where each entry was
      // written with the database as the pass found it: an event the pass appends may take the
      // position of one a copy lost.
      const forgottenAgain = (await reconciliation?.sweep(clock.now())) ?? 0;
      // A committed forgetting the ledger holds and the database does not: the database went
      // back, though the generation did not show it, as for a copy taken just before a forget.
      if (reconciliation !== undefined && restores !== undefined) {
        const undone = reconciliation.undone();
        if (undone > 0) {
          try {
            const declared = await restores.declare({
              reconciled: true,
              past: reconciliation.past(),
            });
            settling = true;
            reconciliation.declared(undone);
            // As one with another a caller's check found since the pass looked. None is left of one
            // whose handling is under way.
            const found = restoring === undefined ? declared : restoring.outstanding();
            if (found !== null) {
              handled = found;
              await restart(found, found === declared);
            }
            reconciledAtOnce += (await reconciliation.sweep(clock.now())) ?? 0;
          } catch (error) {
            logger.error(
              "the restore the forget ledger tells could not be declared; it is tried again",
              { error },
            );
          }
        }
      }
      if (settling) await restores?.settled();
      const rebuilt = (await redactionScrubs?.serve()) ?? false;
      const claimedAt = clock.now();
      const { claimed, unreadable } = await inPass(() => runDue(claimedAt));
      await purgeExpiredKeys(claimedAt);
      const forgotten = (await retention?.sweep(claimedAt)) ?? 0;
      const rewrapped = (await rotation?.sweep(claimedAt)) ?? 0;
      const resealed = (await reseal?.sweep(claimedAt)) ?? 0;
      const purged = (await letterRetention?.sweep(claimedAt)) ?? 0;
      const purgedFailures = (await failureRetention?.sweep(claimedAt)) ?? 0;
      const backfilled = (await backfill?.sweep(claimedAt)) ?? 0;
      const caughtUp = (await recipientCatchUp?.sweep()) ?? 0;
      const dropped = (await stranded?.sweep(claimedAt)) ?? 0;
      if (unreadable !== undefined) throw unreadable.error;
      const done =
        reconciledAtOnce +
        claimed +
        forgotten +
        rewrapped +
        resealed +
        forgottenAgain +
        purged +
        purgedFailures +
        backfilled +
        caughtUp +
        dropped;
      worked = done > 0 || rebuilt;
      return done;
    });

  const schedule = (): void => {
    if (!running) return;
    cancelWait = clock.after(config.runtime.dispatcher.pollIntervalMs, async () => {
      await runOnce().catch((error: unknown) =>
        logger.error("scheduled command worker failed", { error }),
      );
      schedule();
    });
  };

  return {
    start: () => {
      if (running) return;
      running = true;
      schedule();
    },
    stop: async () => {
      running = false;
      cancelWait?.();
      await mutex.drain();
      await Promise.all([
        backfill?.release(),
        retention?.release(),
        rotation?.release(),
        reseal?.release(),
        letterRetention?.release(),
      ]);
    },
    runOnce,
    leaseMs,
    waitingDeadlines: () => waits.size,
    restored: (found, { reconciled } = {}) =>
      mutex.run(async () => {
        if (found === null || found === handled) return false;
        handled = found;
        await restart(found, reconciled);
        return true;
      }),
  };
};
