import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { CommandPipeline } from "../command/pipeline.ts";
import type { Subscriber } from "../dispatch/dispatcher.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import type { Disclosures } from "../recipients/gate.ts";
import { deliverInOrder } from "../shared/in-order.ts";
import type { PendingRetries } from "../shared/pending-retries.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import type { WorkVouch } from "../shared/work-vouch.ts";
import type { TracerFunction } from "../telemetry.ts";
import type { ProcessesRuntime } from "./build-processes.ts";
import { createProcessRetry, type ProcessDeadLetters } from "./dead-letter-retry.ts";
import { createDeadlineStep } from "./deadline-step.ts";
import { createDeadlineDelivery, type ProcessDeadlines } from "./deliver-deadline.ts";
import { createEventDelivery } from "./deliver-event.ts";
import { createProcessFailures } from "./failures.ts";
import { createProcessHandlers } from "./handlers.ts";
import { createResumeParked } from "./resume.ts";
import { createDeadlineSchedule } from "./schedule.ts";
import { createProcessUnits } from "./units.ts";

export const PROCESSES_SUBSCRIBER: "processes" = "processes";

export interface ProcessRunner extends Subscriber, ProcessDeadlines, ProcessDeadLetters {}

export interface CreateProcessRunnerArgs {
  readonly processes: ProcessesRuntime;
  readonly aggregates: AggregatesRuntime;
  readonly pipeline: CommandPipeline;
  readonly storage: AppStorage;
  readonly config: ResolvedConfig;
  readonly tracer: TracerFunction;
  readonly personalCategories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly pendingRetries: PendingRetries;
  readonly logger: Logger;
  readonly intentions: ForgetIntentions;
  readonly recordAccess: RecordAccess;
  readonly disclosures?: Disclosures | undefined;
  readonly returns?: PortReturns | undefined;
  readonly vouch?: Pick<WorkVouch, "work"> | undefined;
}

export interface CreateProcessRunnerFunction {
  (args: CreateProcessRunnerArgs): ProcessRunner;
}

/**
 * A process that holds an event is handed none of the later events of the batch, so none of them
 * overtakes it.
 */
export const createProcessRunner: CreateProcessRunnerFunction = ({
  personalCategories,
  recipients,
  processes,
  aggregates,
  pipeline,
  storage,
  config,
  tracer,
  ids,
  clock,
  pendingRetries,
  logger,
  intentions,
  recordAccess,
  disclosures,
  returns,
  vouch,
}) => {
  const units = createProcessUnits({ storage, config, ids, clock });
  const failures = createProcessFailures({
    aggregates,
    keys: storage.personalKeys,
    ids,
    clock,
    logger,
  });
  const handlers = createProcessHandlers({
    aggregates,
    pipeline,
    config,
    tracer,
    personalCategories,
    recipients,
    ids,
    clock,
    logger,
    intentions,
    keys: storage.personalKeys,
    recordAccess,
    disclosures,
    returns,
    vouch,
  });
  const schedule = createDeadlineSchedule({ storage, units, clock });
  const deadlineStep = createDeadlineStep({ units, handlers, ids });
  const resume = createResumeParked({
    aggregates,
    storage,
    units,
    failures,
    handlers,
    deadlineStep,
    schedule,
    logger,
  });
  const events = createEventDelivery({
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
  });
  const deadlines = createDeadlineDelivery({
    processes,
    units,
    failures,
    schedule,
    deadlineStep,
    config,
    clock,
    logger,
  });
  const deadLetters = createProcessRetry({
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
  });
  return {
    name: PROCESSES_SUBSCRIBER,
    kind: "process",
    handles: (event) =>
      (processes.byEvent[qualifiedEventType(event.aggregateType, event.type)]?.length ?? 0) > 0,
    readsToRoute: (event) =>
      (processes.byEvent[qualifiedEventType(event.aggregateType, event.type)] ?? []).some(
        (process) => process.readsToRoute(event),
      ),
    process: (batch) =>
      deliverInOrder({ events: batch, byEvent: processes.byEvent, deliver: events.deliver }),
    handleDeadline: deadlines.handleDeadline,
    failDeadline: deadlines.failDeadline,
    lostRace: deadlines.lostRace,
    retryOf: deadlines.retryOf,
    retry: deadLetters.retry,
    retryDeadline: deadLetters.retryDeadline,
    parkedBehind: deadLetters.parkedBehind,
    stillParked: deadLetters.stillParked,
    abandon: deadLetters.abandon,
  };
};
