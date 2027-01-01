import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  DeadLetterNotRetriableError,
  DeadLetterSettledError,
  NotFoundError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import { isRetiredProcess } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { eventReadings } from "../events/event-readings.ts";
import { actedBy } from "../shared/causation.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { ProcessesRuntime, ProcessRuntime } from "./build-processes.ts";
import type { DeadlineStep } from "./deadline-step.ts";
import { PROCESS_DEADLINE_COMMAND, reachedKey } from "./deadlines.ts";
import type { DeadlineTarget } from "./deliver-deadline.ts";
import { blockedOn } from "./failures.ts";
import type { ProcessHandlers } from "./handlers.ts";
import {
  carriedState,
  instanceContext,
  lifecycleEntries,
  type ProcessInstance,
} from "./lifecycle.ts";
import type { ResumeParked } from "./resume.ts";
import { completesOn, handledEntries, handlerOf, letThrough, pendingFollowUp } from "./routes.ts";
import type { DeadlineSchedule } from "./schedule.ts";
import type { ProcessUnits } from "./units.ts";

interface RetryArgs {
  /**
   * Identifies this retry, so the handler's `idempotencyKey` differs from the failed run's.
   */
  readonly retryId: string;
  /**
   * The id of the dead letter being retried: the retry goes on only while it is the failure its
   * instance is blocked on or, for a follow-up of a timed-out instance, while it is still failed.
   */
  readonly letter?: string | undefined;
}

export interface RetryProcessArgs extends RetryArgs {
  /**
   * The process name as a dead letter records it, e.g. `order.orderPayment`.
   */
  readonly process: string;
  readonly event: StoredEvent;
  /**
   * The instance the letter records; left out, the event is routed to one as on delivery.
   */
  readonly instanceId?: string | undefined;
  /**
   * Who retries, who then acts in place of the event's actor.
   */
  readonly actor?: string | undefined;
}

export interface RetryDeadlineArgs extends RetryArgs {
  readonly payload: DeadlineTarget;
  readonly context: CausationContext;
}

/**
 * What the dead letters ask of processes about the letters they file.
 */
export interface ProcessDeadLetters {
  /**
   * Ignores the inbox ledger. The retried step is one unit of work; a failed process then drains
   * its parked events in order before it resumes, one unit each; one that fails again becomes the
   * new failure, and the rest stay parked, unless it met what newer code wrote, which rejects the
   * retry instead. A follow-up of a timed-out instance has nothing to drain, so its retry marks
   * `letter` retried in its own unit and resolves to `true`; any other resolves to `false`, leaving
   * the letter to the caller.
   */
  retry(args: RetryProcessArgs): Promise<boolean>;
  /**
   * Runs again the deadline a process failed on, with a new `idempotencyKey`, then resumes the
   * instance as `retry` does. When a restriction held the instance, the parked events run first
   * instead, and the deadline is scheduled again if it is still pending.
   */
  retryDeadline(args: RetryDeadlineArgs): Promise<void>;
  /**
   * How many events wait behind a process dead letter: those parked on its instance while the
   * failure it records keeps the instance failed. `0` for any other letter.
   */
  parkedBehind(letter: StoredDeadLetter): Promise<number>;
  /**
   * After a retry of a process dead letter: how many steps of its instance still wait because
   * the process failed again, the one it failed on included, whether an event or a deadline. `0`
   * once it resumed.
   */
  stillParked(letter: StoredDeadLetter): Promise<number>;
  /**
   * Discards a process dead letter: marks it `discarded` at `at` and, while its instance is failed
   * on it, ends the instance with `ProcessAbandoned`, acted by `actor`, in one unit. Rejects with
   * `DeadLetterSettledError` a letter no longer `failed`, writing nothing.
   */
  abandon(args: AbandonProcessArgs): Promise<void>;
}

export interface AbandonProcessArgs {
  readonly letter: StoredDeadLetter;
  readonly at: Date;
  readonly actor?: string | undefined;
}

export interface CreateProcessRetryArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly storage: Pick<AppStorage, "eventStore" | "personalKeys">;
  readonly units: ProcessUnits;
  readonly handlers: ProcessHandlers;
  readonly schedule: DeadlineSchedule;
  readonly deadlineStep: DeadlineStep;
  readonly resume: ResumeParked;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface CreateProcessRetryFunction {
  (args: CreateProcessRetryArgs): ProcessDeadLetters;
}

const failedOnAnotherStep = (
  process: ProcessRuntime,
  instanceId: string,
): DeadLetterNotRetriableError =>
  runtimeText(
    new DeadLetterNotRetriableError(
      `Process "${process.name}" is failed on another step for ${instanceId}; retry the dead letter of that failure first`,
    ),
  );

// A process the app no longer runs: a retired one's letters can only be discarded.
const registered = (
  aggregates: AggregatesRuntime,
  processes: ProcessesRuntime,
  name: string,
): ProcessRuntime => {
  const process = processes.byName[name];
  if (process === undefined) {
    throw runtimeText(
      new DeadLetterNotRetriableError(
        isRetiredProcess(aggregates, name)
          ? `Process "${name}" is retired: discard its dead letter`
          : `Process "${name}" is no longer in the registry`,
      ),
    );
  }
  return process;
};

export const createProcessRetry: CreateProcessRetryFunction = ({
  aggregates,
  processes,
  storage,
  units,
  handlers,
  schedule,
  deadlineStep,
  resume,
  clock,
  logger,
}) => {
  const { load } = units.live;

  const retry = async ({
    process: name,
    event,
    instanceId: recorded,
    retryId,
    letter,
    actor,
  }: RetryProcessArgs): Promise<boolean> => {
    const process = registered(aggregates, processes, name);
    const instanceId = recorded ?? process.instanceOf(event);
    const instance = instanceId === null ? null : await load(process, instanceId);
    const failedHere =
      instance?.status === "failed" &&
      instance.failure?.eventId === event.id &&
      blockedOn(instance, letter);
    const handler = handlerOf(process, event);
    const followUp = instance !== null && pendingFollowUp(instance, event);
    if (handler === undefined && !failedHere && !followUp) {
      throw runtimeText(
        new DeadLetterNotRetriableError(
          `Process "${process.name}" no longer handles ${event.type}`,
        ),
      );
    }
    if (instanceId === null || instance === null || !instance.exists) {
      throw runtimeText(
        new NotFoundError(
          `Process "${process.name}" has no instance for ${event.aggregateType}:${event.aggregateId}`,
        ),
      );
    }
    if (instance.status === "failed" && !failedHere) throw failedOnAnotherStep(process, instanceId);
    let settled = false;
    const reading = eventReadings({ aggregates, storage, event });
    await units.commit(async (unit, within) => {
      settled = false;
      const current = await within.load(process, instanceId);
      const pending = pendingFollowUp(current, event);
      if (current.status !== "started" && current.status !== "failed" && !pending) return;
      if (pending && letter !== undefined) {
        // On every run, a rerun after a conflict included: a letter settled meanwhile runs nothing.
        if ((await unit.deadLetterStore.get(letter))?.status !== "failed") {
          throw new DeadLetterSettledError({ id: letter });
        }
        await unit.deadLetterStore.updateStatus(letter, "retried", clock.now());
        settled = true;
      }
      if (current.handledEventIds.has(event.id)) {
        if (!completesOn(process, event)) return;
        await within.append(process, instanceId, current, [
          lifecycleEntries.completed(event, actor),
        ]);
      } else {
        let state: object;
        if (handler === undefined) {
          state = carriedState(current);
          letThrough(process, instanceId, event, logger);
        } else {
          state = await handlers.runEventHandler({
            process,
            event: await reading.next(),
            instanceId,
            instance: current,
            attempt: 1,
            retryId,
            actor,
            within: unit,
          });
        }
        await within.append(
          process,
          instanceId,
          current,
          handledEntries(process, current, event, state, actor),
        );
      }
      await schedule.stage(unit, process, instanceId);
    });
    if (!settled) {
      await resume.resumeParked(process, instanceId, letter, actor ?? event.metadata.actor);
    }
    logger.info("process handler retried", { process: process.name, eventId: event.id });
    return settled;
  };

  const retryDeadline = async ({
    payload,
    context,
    retryId,
    letter,
  }: RetryDeadlineArgs): Promise<void> => {
    const process = registered(aggregates, processes, payload.process);
    const instance = await load(process, payload.aggregateId);
    const failed = instance.failure?.deadline;
    if (instance.status === "failed" && !blockedOn(instance, letter)) {
      throw failedOnAnotherStep(process, payload.aggregateId);
    }
    if (instance.status !== "failed" || failed === undefined) {
      throw runtimeText(
        new NotFoundError(
          `Process "${process.name}" has no failed deadline for ${payload.aggregateId}`,
        ),
      );
    }
    await units.commit(async (unit, within) => {
      const current = await within.load(process, payload.aggregateId);
      // A concurrent retry of the same letter may have run the deadline already: the timeout
      // then ended the instance, which `reached` does not record.
      if (
        current.status !== "failed" ||
        !blockedOn(current, letter) ||
        current.reached.has(reachedKey(failed))
      ) {
        return;
      }
      // What arrived while a restriction held the deadline may end the process or move the
      // deadline: it is drained first, and the worker then runs the deadline if it is still due.
      if (current.heldByRestriction && current.parked.length > 0) return;
      await deadlineStep.attempt({
        unit,
        process,
        instanceId: payload.aggregateId,
        instance: current,
        due: failed,
        context: { ...context, correlationId: current.correlationId ?? context.correlationId },
        retryId,
      });
      await schedule.stage(unit, process, payload.aggregateId);
    });
    await resume.resumeParked(process, payload.aggregateId, letter, context.actor);
  };

  // The process and instance a letter is about; `null` once the process left the registry or its
  // event can no longer be read.
  const subjectOfLetter = async (
    letter: StoredDeadLetter,
  ): Promise<{ readonly process: ProcessRuntime; readonly instanceId: string } | null> => {
    const process = processes.byName[letter.handler];
    if (letter.kind !== "process" || process === undefined) return null;
    const instanceId =
      letter.instanceId ??
      (letter.eventType === PROCESS_DEADLINE_COMMAND
        ? letter.aggregateId
        : await units.live
            .parkedEvent({
              eventId: letter.eventId,
              aggregateType: letter.aggregateType,
              aggregateId: letter.aggregateId,
            })
            .then((event) => process.instanceOf(event))
            .catch(() => null));
    return instanceId === null ? null : { process, instanceId };
  };

  const instanceOfLetter = async (letter: StoredDeadLetter): Promise<ProcessInstance | null> => {
    const subject = await subjectOfLetter(letter);
    return subject === null ? null : load(subject.process, subject.instanceId);
  };

  return {
    retry,
    retryDeadline,
    parkedBehind: async (letter) => {
      const instance = letter.status === "failed" ? await instanceOfLetter(letter) : null;
      const failure = instance?.failure;
      return instance?.status === "failed" && failure?.letterId === letter.id
        ? instance.parked.filter((parked) => parked.eventId !== failure.eventId).length
        : 0;
    },
    abandon: async ({ letter, at, actor }) => {
      const subject = await subjectOfLetter(letter);
      await units.commit(async (unit, within) => {
        const stored = await unit.deadLetterStore.get(letter.id);
        if (stored?.status !== "failed") throw new DeadLetterSettledError({ id: letter.id });
        await unit.deadLetterStore.updateStatus(letter.id, "discarded", at);
        if (subject === null) return;
        const { process, instanceId } = subject;
        const current = await within.load(process, instanceId);
        if (current.status !== "failed" || !blockedOn(current, letter.id)) return;
        await within.append(process, instanceId, current, [
          lifecycleEntries.abandoned(letter.id, {
            ...instanceContext(process, instanceId, current),
            ...actedBy(actor),
          }),
        ]);
        await schedule.stage(unit, process, instanceId);
      });
      logger.info("process abandoned", {
        process: processes.byName[letter.handler]?.name ?? letter.handler,
        letterId: letter.id,
      });
    },
    stillParked: async (letter) => {
      const instance = await instanceOfLetter(letter);
      return instance?.status === "failed"
        ? instance.parked.length + (instance.failure?.deadline === undefined ? 0 : 1)
        : 0;
    },
  };
};
