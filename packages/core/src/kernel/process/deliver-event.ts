import type { Storage } from "../../adapter/adapter.ts";
import type { NewDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { ClaimLostError, ConcurrencyError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { readOrThrow, unreadOf } from "../aggregate/unread.ts";
import { causedBy } from "../shared/causation.ts";
import type { ReactionOutcome } from "../shared/in-order.ts";
import type { PendingRetries } from "../shared/pending-retries.ts";
import { runAttempt } from "../shared/reaction-attempt.ts";
import type { UnitOfWork } from "../unit-of-work/unit-of-work.ts";
import type { ProcessRuntime } from "./build-processes.ts";
import type { ProcessFailures } from "./failures.ts";
import type { ProcessHandlers } from "./handlers.ts";
import {
  instanceContext,
  type LifecycleEntry,
  lifecycleEntries,
  type ProcessFailure,
  type ProcessInstance,
} from "./lifecycle.ts";
import { actsOn, completesOn, followsUp, handledEntries, handlerOf, startsOn } from "./routes.ts";
import type { DeadlineSchedule } from "./schedule.ts";
import type { ProcessUnits } from "./units.ts";

/**
 * How the dispatcher's events reach process instances.
 */
export interface EventDelivery {
  /**
   * What one event does to its instance is one unit of work: the start, the handler's commands,
   * the lifecycle events, the deadline entry and, for an event its handler runs on, the inbox
   * claim, committed together or not at all. An event for an instance that has ended, or that
   * was handled already, takes no claim and writes nothing, except a follow-up of a timed-out
   * instance: its handler runs as on a running one, and a failure files a letter only. A retriable failure holds the event for the inbox ledger to
   * retry. A commit that finds the instance moved, by a deadline or another instance, runs the
   * step again on the instance as it now is, up to `runtime.commands.concurrencyRetries` times,
   * without spending an attempt. An event for a failed instance is parked behind the failure,
   * or held while another delivery holds its claim.
   */
  deliver(process: ProcessRuntime, event: StoredEvent): Promise<ReactionOutcome>;
}

// What a step came to beyond what it staged: the event parked behind a failure, or a step that
// only the event's claim may take.
type StepOutcome = "parked" | "claim" | undefined;

export interface CreateEventDeliveryArgs {
  readonly units: ProcessUnits;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly failures: ProcessFailures;
  readonly handlers: ProcessHandlers;
  readonly schedule: DeadlineSchedule;
  readonly storage: Storage;
  readonly config: ResolvedConfig;
  readonly clock: Clock;
  readonly pendingRetries: PendingRetries;
  readonly logger: Logger;
}

export interface CreateEventDeliveryFunction {
  (args: CreateEventDeliveryArgs): EventDelivery;
}

export const createEventDelivery: CreateEventDeliveryFunction = ({
  units,
  aggregates,
  failures,
  handlers,
  schedule,
  storage,
  config,
  clock,
  pendingRetries,
  logger,
}) => {
  const leaseMs = (process: ProcessRuntime): number => process.handlerTimeoutMs * 2;

  // Whether `event` waits behind the instance's failure: not the event that failed, delivered
  // again. An instance given up is `abandoned` and parks nothing, whatever became of its letter.
  const parks = (
    process: ProcessRuntime,
    event: StoredEvent,
    instance: ProcessInstance,
    failure: ProcessFailure,
  ): boolean =>
    actsOn(process, event) &&
    event.id !== failure.eventId &&
    !instance.handledEventIds.has(event.id) &&
    !instance.parked.some((parked) => parked.eventId === event.id);

  // The letter of a failure discarded before `ProcessAbandoned` existed: the instance is abandoned
  // now, while the letter still says so, rather than parking for good.
  const discardedLetter = async (
    unit: UnitOfWork,
    failure: ProcessFailure,
  ): Promise<string | null> => {
    const { letterId } = failure;
    if (letterId === undefined) return null;
    return (await unit.deadLetterStore.get(letterId))?.status === "discarded" ? letterId : null;
  };

  const claimPending = async (
    unit: UnitOfWork,
    process: ProcessRuntime,
    event: StoredEvent,
  ): Promise<boolean> =>
    (await unit.inboxLedger.get({ handler: process.identity, eventId: event.id }))?.status ===
    "pending";

  // The instance with its start staged in `entries` when `event` starts it, its timeout and
  // correlation set as the step reads them; as it is otherwise.
  const started = (
    process: ProcessRuntime,
    event: StoredEvent,
    instance: ProcessInstance,
    entries: LifecycleEntry[],
  ): ProcessInstance => {
    if (instance.exists || !startsOn(process, event)) return instance;
    const timeoutAt = new Date(Date.parse(event.timestamp) + process.lifetimeMs).toISOString();
    entries.push(lifecycleEntries.started(event, process.initialState, timeoutAt));
    return { ...instance, timeoutAt, correlationId: event.metadata.correlationId };
  };

  // Stages what `event` does to its instance. Taken with no claim (`attempt` null), a step stages
  // nothing and comes to `claim` when it finds a handler to run, the instance having been resumed
  // since it was routed, or an event to park whose claim is pending: only the holder of the
  // event's claim runs its handler, and a drain runs a parked event's handler with none.
  const step = async (
    unit: UnitOfWork,
    process: ProcessRuntime,
    event: StoredEvent,
    instanceId: string,
    attempt: number | null,
  ): Promise<StepOutcome> => {
    const within = units.over(unit);
    const entries: LifecycleEntry[] = [];
    const instance = started(process, event, await within.load(process, instanceId), entries);
    const failure = instance.status === "failed" ? instance.failure : null;
    let outcome: StepOutcome;
    if (failure !== null) {
      const letterId = await discardedLetter(unit, failure);
      if (letterId !== null) {
        entries.push(
          lifecycleEntries.abandoned(letterId, instanceContext(process, instanceId, instance)),
        );
      } else if (parks(process, event, instance, failure)) {
        if (attempt === null && (await claimPending(unit, process, event))) return "claim";
        entries.push(
          lifecycleEntries.parked(event, storedAggregateType(aggregates, event.aggregateType)),
        );
        outcome = "parked";
      }
    } else if (instance.status === "started" || followsUp(process, instance, event)) {
      if (handlerOf(process, event) !== undefined && !instance.handledEventIds.has(event.id)) {
        if (attempt === null) return "claim";
        readOrThrow(event);
        const state = await handlers.runEventHandler({
          process,
          event,
          instanceId,
          instance,
          attempt,
          within: unit,
        });
        entries.push(...handledEntries(process, instance, event, state));
      } else if (completesOn(process, event)) {
        entries.push(lifecycleEntries.completed(event));
      }
    }
    if (entries.length === 0) return outcome;
    await within.append(process, instanceId, instance, entries);
    await schedule.stage(unit, process, instanceId);
    return outcome;
  };

  const parkedLog = (process: ProcessRuntime, event: StoredEvent, instanceId: string): void => {
    logger.info("process event parked behind a failure", {
      process: process.name,
      aggregateId: instanceId,
      eventId: event.id,
    });
  };

  // Stages what giving up on `event` records: the dead letter, and `ProcessFailed` while the
  // instance still runs, after its start when `event` is what starts it, with its deadline entry.
  // Resolves to the letter, sealed under whom the event or else the instance's state names.
  const failFor = async (
    unit: UnitOfWork,
    process: ProcessRuntime,
    event: StoredEvent,
    instanceId: string,
    letterOf: (instance: ProcessInstance) => Promise<NewDeadLetter>,
  ): Promise<NewDeadLetter> => {
    const within = units.over(unit);
    const entries: LifecycleEntry[] = [];
    const current = started(process, event, await within.load(process, instanceId), entries);
    const letter = await letterOf(current);
    if (current.status === "started") {
      entries.push(lifecycleEntries.failed({ eventId: event.id }, letter, causedBy(event)));
      await within.append(process, instanceId, current, entries);
      await schedule.stage(unit, process, instanceId);
    }
    await unit.deadLetterStore.add(letter);
    return letter;
  };

  const readAgain = ({ id, type, aggregateType, aggregateId }: StoredEvent): Promise<StoredEvent> =>
    units.live.parkedEvent({
      eventId: id,
      eventType: type,
      aggregateType: storedAggregateType(aggregates, aggregateType),
      aggregateId,
    });

  const handle = async (
    process: ProcessRuntime,
    event: StoredEvent,
    instanceId: string,
  ): Promise<ReactionOutcome> => {
    let parked = false;
    let ran = false;
    let letter: NewDeadLetter;
    const outcome = await runAttempt({
      storage,
      key: { handler: process.identity, eventId: event.id },
      retry: config.forAggregate(process.aggregate).processes.retry,
      backoff: config.runtime.dispatcher.backoff,
      leaseMs: leaseMs(process),
      concurrencyRetries: config.runtime.commands.concurrencyRetries,
      clock,
      pendingRetries,
      run: async (unit, attempt) => {
        // A run again may follow one refused because a key the event opened under is gone: it would
        // be refused each time, were the event not read anew.
        const read = ran && unreadOf(event) === undefined ? await readAgain(event) : event;
        ran = true;
        parked = (await step(unit, process, read, instanceId, attempt)) === "parked";
      },
      giveUp: async (unit, error, attempts, errorType) => {
        // A give-up commits no park, whatever a run that rolled back staged.
        parked = false;
        letter = await failFor(unit, process, event, instanceId, (instance) =>
          failures.letterOf(
            process,
            failures.subjectOf(process, event, { instanceId, instance }),
            error,
            attempts,
            errorType,
          ),
        );
      },
      gaveUp: (_attempts, _errorType, error) => {
        failures.filed(process, letter, error);
      },
      willRetry: (attempts, error) => {
        logger.warn("process handler failed; will retry", {
          process: process.name,
          eventId: event.id,
          attempts,
          error,
        });
      },
    });
    if (parked && outcome === "done") parkedLog(process, event, instanceId);
    return outcome;
  };

  const uncorrelated = async (
    process: ProcessRuntime,
    event: StoredEvent,
    error: unknown,
  ): Promise<ReactionOutcome> => {
    const key = { handler: process.identity, eventId: event.id };
    if ((await storage.inboxLedger.get(key))?.status === "succeeded") return "done";
    const claimId = await storage.inboxLedger.tryClaim({
      ...key,
      now: clock.now(),
      leaseMs: leaseMs(process),
    });
    if (claimId === null) return "hold";
    const letter = await failures.letterOf(
      process,
      failures.subjectOf(process, event, null),
      error,
      1,
      "terminal",
    );
    try {
      await units.commit(async (unit) => {
        await unit.deadLetterStore.add(letter);
        await unit.inboxLedger.complete({ ...key, claimId });
      });
    } catch (failure) {
      if (failure instanceof ClaimLostError) return "hold";
      throw failure;
    }
    failures.filed(process, letter, error);
    return "done";
  };

  const handleEvent = async (
    process: ProcessRuntime,
    event: StoredEvent,
  ): Promise<ReactionOutcome> => {
    let instanceId: string | null;
    try {
      instanceId = process.instanceOf(event);
    } catch (error) {
      return uncorrelated(process, event, error);
    }
    if (instanceId === null) return "done";
    // Routed on the instance as the store holds it; the step loads it again through its unit.
    const instance = await units.live.load(process, instanceId);
    if (followsUp(process, instance, event)) return handle(process, event, instanceId);
    const ended = instance.exists
      ? instance.status === "completed" ||
        instance.status === "timed_out" ||
        instance.status === "abandoned"
      : !startsOn(process, event);
    if (ended) return "done";
    if (
      instance.status === "started" &&
      handlerOf(process, event) !== undefined &&
      !instance.handledEventIds.has(event.id)
    ) {
      return handle(process, event, instanceId);
    }
    let outcome: StepOutcome;
    await units.commit(async (unit) => {
      outcome = await step(unit, process, event, instanceId, null);
    });
    if (outcome === "claim") return handle(process, event, instanceId);
    if (outcome === "parked") parkedLog(process, event, instanceId);
    return "done";
  };

  return {
    deliver: async (process, event) => {
      try {
        return await handleEvent(process, event);
      } catch (error) {
        if (!(error instanceof ConcurrencyError)) throw error;
        logger.debug("process stream moved; will redeliver", {
          process: process.name,
          eventId: event.id,
        });
        return "hold";
      }
    },
  };
};
