import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { ScheduledCommand, Scheduler } from "../../adapter/storage/scheduler.ts";
import type { ResolvedConfig, ResolvedRetryConfig } from "../../config/types.ts";
import { ConfigurationError, NotFoundError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { Logger } from "../../contracts/logger.ts";
import { currentAggregateType, storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { causedBy } from "../shared/causation.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import type { UnitOfWork } from "../unit-of-work/unit-of-work.ts";
import type { PoliciesRuntime, PolicyRuntime } from "./build-policies.ts";
import type { PolicyExecutor } from "./executor.ts";

/**
 * The scheduler command type of a delayed policy run. Not a user command.
 */
export const DELAYED_POLICY_COMMAND: "bounda.DelayedPolicy" = "bounda.DelayedPolicy";

/**
 * What the scheduler keeps for a delayed policy run: the policy and where its event is, never the
 * event itself, so the handler reads it upcast to the shape it has when the run comes due. The
 * policy and the event's aggregate are kept by their identities, which a rename keeps.
 */
export interface DelayedPolicyPayload {
  readonly policy: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly aggregateType: string;
  readonly position: number;
}

export interface ScheduleDelayedPolicyArgs {
  readonly scheduler: Scheduler;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly policy: PolicyRuntime;
  readonly delayMs: number;
  readonly event: StoredEvent;
  readonly now: Date;
}

export interface ScheduleDelayedPolicyFunction {
  (args: ScheduleDelayedPolicyArgs): Promise<void>;
}

/**
 * Keyed by the policy and the event, so delivering the event again schedules the same run.
 */
export const scheduleDelayedPolicy: ScheduleDelayedPolicyFunction = ({
  scheduler,
  aggregates,
  policy,
  delayMs,
  event,
  now,
}) =>
  scheduler.schedule({
    dedupeKey: `policy:${policy.identity}:${event.id}`,
    command: {
      type: DELAYED_POLICY_COMMAND,
      aggregateId: event.aggregateId,
      payload: {
        policy: policy.identity,
        eventId: event.id,
        eventType: event.type,
        aggregateType: storedAggregateType(aggregates, event.aggregateType),
        position: event.position,
      } satisfies DelayedPolicyPayload,
    },
    executeAt: new Date(new Date(event.timestamp).getTime() + delayMs),
    scheduledAt: now,
    context: causedBy(event),
  });

/**
 * How the scheduled-command worker runs the delayed policy entries it claims.
 */
export interface DelayedPolicies {
  isDelayedPolicy(entry: ScheduledCommand): boolean;
  /**
   * Runs the policy for `event`, as `eventOf` read it, on `within`, the worker's unit of work for
   * the entry. A policy no longer in the registry or an event that is gone fails for good; a
   * policy whose `on` no longer holds the event's type, retired or not, runs nothing, so the entry
   * settles, with a warning.
   */
  run(entry: ScheduledCommand, event: StoredEvent | undefined, within: UnitOfWork): Promise<void>;
  /**
   * The retry settings of the policy's aggregate, the same a live run of it gets.
   */
  retryOf(entry: ScheduledCommand): ResolvedRetryConfig;
  payloadOf(entry: ScheduledCommand): DelayedPolicyPayload;
  // The entry's policy by its name now, for what is handed out.
  policyOf(entry: ScheduledCommand): string;
  /**
   * The entry's event, read by its position; `undefined` once it is gone.
   */
  eventOf(entry: ScheduledCommand): Promise<StoredEvent | undefined>;
}

export interface CreateDelayedPoliciesArgs {
  readonly policies: PoliciesRuntime;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly executor: PolicyExecutor;
  /**
   * The kernel's event store, which upcasts, to read the event with.
   */
  readonly eventStore: EventStore;
  readonly config: ResolvedConfig;
  readonly logger: Logger;
}

export interface CreateDelayedPoliciesFunction {
  (args: CreateDelayedPoliciesArgs): DelayedPolicies;
}

/**
 * The event is read by its global position, one row, through the upcasting event store.
 */
export const createDelayedPolicies: CreateDelayedPoliciesFunction = ({
  policies,
  aggregates,
  executor,
  eventStore,
  config,
  logger,
}) => {
  const payloadOf = (entry: ScheduledCommand): DelayedPolicyPayload =>
    entry.command.payload as DelayedPolicyPayload;

  const eventOf = async (entry: ScheduledCommand): Promise<StoredEvent | undefined> => {
    const payload = payloadOf(entry);
    const [event] = await eventStore.readAll({ afterPosition: payload.position - 1, limit: 1 });
    return event?.id === payload.eventId ? event : undefined;
  };

  return {
    isDelayedPolicy: (entry) => entry.command.type === DELAYED_POLICY_COMMAND,
    payloadOf,
    policyOf: (entry) => {
      const { policy } = payloadOf(entry);
      return policies.byName[policy]?.name ?? policy;
    },
    eventOf,
    retryOf: (entry) => {
      const policy = policies.byName[payloadOf(entry).policy];
      return policy === undefined
        ? config.runtime.policies.retry
        : config.forAggregate(policy.aggregate).policies.retry;
    },
    run: async (entry, event, within) => {
      const payload = payloadOf(entry);
      const policy = policies.byName[payload.policy];
      if (policy === undefined) {
        throw runtimeText(
          new ConfigurationError(`Policy "${payload.policy}" is no longer in the registry`),
        );
      }
      if (event === undefined) {
        const aggregateType = currentAggregateType({ aggregates }, payload.aggregateType);
        throw runtimeText(
          new NotFoundError(
            `Event ${payload.eventId} of ${aggregateType}:${entry.command.aggregateId} not found`,
          ),
        );
      }
      if (event.aggregateType !== policy.source || !policy.on.includes(event.type)) {
        logger.warn("delayed policy run dropped: the policy no longer handles its event", {
          policy: policy.name,
          eventId: event.id,
          eventType: `${event.aggregateType}.${event.type}`,
        });
        return;
      }
      await executor.run({ policy, event, attempt: entry.attempts + 1, within });
    },
  };
};
