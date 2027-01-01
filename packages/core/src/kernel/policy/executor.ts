import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import { storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { CommandPipeline } from "../command/pipeline.ts";
import { createReactionCommands } from "../command/reaction-commands.ts";
import { type RecordAccess, recorded } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import { movedIn, openedUnder, withoutRetained } from "../personal-data/event-store.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { personTouchedByEvent } from "../personal-data/persons.ts";
import { refuseRestrictedRead } from "../personal-data/refusal.ts";
import { readReturned } from "../personal-data/returned.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { bindPorts } from "../ports/bind.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import { type Disclosures, openedOf } from "../recipients/gate.ts";
import { actedBy, causedBy } from "../shared/causation.ts";
import { deriveIdempotencyKey } from "../shared/idempotency-key.ts";
import { withTimeout } from "../shared/timeout.ts";
import { withPorts } from "../shared/with-ports.ts";
import { concernsSomeone, type WorkVouch } from "../shared/work-vouch.ts";
import { ATTRIBUTES, actorAttribute, type TracerFunction, traced } from "../telemetry.ts";
import type { UnitStores } from "../unit-of-work/unit-of-work.ts";
import type { PolicyRuntime } from "./build-policies.ts";

export interface RunPolicyArgs {
  readonly policy: PolicyRuntime;
  readonly event: StoredEvent;
  /**
   * Which run this is for the event, counting the failed ones before it.
   */
  readonly attempt: number;
  /**
   * Set when an operator retries a dead letter, so the handler gets a new idempotency key.
   */
  readonly retryId?: string | undefined;
  /**
   * Who retries the dead letter, who then acts in place of the event's actor.
   */
  readonly actor?: string | undefined;
  /**
   * The unit of work the run's commands write to, to commit with the attempt.
   */
  readonly within: UnitStores;
}

/**
 * The live subscriber, the worker running a delayed policy and a dead-letter retry all run
 * policies through it, so the handler always gets the same arguments, time budget and trace.
 */
export interface PolicyExecutor {
  run(args: RunPolicyArgs): Promise<void>;
}

export interface CreatePolicyExecutorArgs {
  readonly aggregates: AggregatesRuntime;
  readonly pipeline: CommandPipeline;
  readonly config: ResolvedConfig;
  readonly tracer: TracerFunction;
  readonly personalCategories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly intentions: ForgetIntentions;
  /**
   * The keys a run on restricted data reads the categories of, and what its ports return is read
   * under.
   */
  readonly keys: Pick<PersonalKeys, "find" | "heldAllOf" | "create">;
  readonly recordAccess: RecordAccess;
  readonly disclosures?: Disclosures | undefined;
  readonly returns?: PortReturns | undefined;
  readonly vouch?: Pick<WorkVouch, "work"> | undefined;
}

export interface CreatePolicyExecutorFunction {
  (args: CreatePolicyExecutorArgs): PolicyExecutor;
}

export const createPolicyExecutor: CreatePolicyExecutorFunction = ({
  personalCategories,
  recipients,
  aggregates,
  pipeline,
  config,
  tracer,
  ids,
  clock,
  logger,
  intentions,
  keys,
  recordAccess,
  disclosures,
  returns,
  vouch,
}) => ({
  run: async ({ policy, event: delivered, attempt, retryId, actor, within }) => {
    // What a forgetting kept reads as `null` to a policy that declares no basis for it.
    const event = policy.restricted === null ? withoutRetained(delivered) : delivered;
    within.read(openedUnder(event));
    // The runtime's own events name no person and carry ids alone: telling those the data went to
    // of a restriction or a forgetting is what a policy on them is for.
    const person = personTouchedByEvent({ aggregates, event });
    // The restricted persons `basis` let the run read, its ports' answers included.
    const reads = { opened: openedUnder(event), touches: person === null ? [] : [person] };
    if (concernsSomeone(reads)) {
      within.given([
        {
          event,
          stream: {
            aggregateType: storedAggregateType(aggregates, event.aggregateType),
            aggregateId: event.aggregateId,
          },
        },
      ]);
    }
    const letThrough = new Set(
      await refuseRestrictedRead({
        persons: within.persons,
        keys,
        ...reads,
        basis: policy.restricted ?? undefined,
      }),
    );
    if (concernsSomeone(reads)) await vouch?.work();
    // Last of all, so that nothing is waited for between this and the handler.
    await within.standing();
    const idempotencyKey = deriveIdempotencyKey({
      kind: "policy",
      handler: policy.identity,
      subject: event.id,
      retryId,
    });
    const context = { ...causedBy(event), ...actedBy(actor) };
    const reaction = createReactionCommands({
      aggregates,
      pipeline,
      context,
      idempotencyKey,
      within,
      logger,
      ids,
      clock,
      personalCategories,
      recipients,
      batchSize: config.runtime.dispatcher.batchSize,
      intentions,
      maxChainDepth: config.forAggregate(policy.aggregate).policies.maxChainDepth,
      restricted: policy.restricted,
      handler: policy.name,
      recordAccess,
      moved: movedIn(event),
    });
    const handled = traced({
      tracer,
      errorText: config.runtime.telemetry.errorText,
      name: `bounda.policy ${policy.name}`,
      attributes: {
        [ATTRIBUTES.policy]: policy.name,
        [ATTRIBUTES.eventId]: event.id,
        [ATTRIBUTES.eventType]: event.type,
        [ATTRIBUTES.aggregateType]: event.aggregateType,
        [ATTRIBUTES.aggregateId]: event.aggregateId,
        [ATTRIBUTES.correlationId]: event.metadata.correlationId,
        [ATTRIBUTES.attempt]: attempt,
        ...actorAttribute(context.actor),
      },
      run: async () => {
        await withTimeout({
          run: async () => {
            await policy.handler(
              withPorts(
                bindPorts({ disclosures, returns }, policy.aggregate, policy.ports, {
                  opened: () => openedOf(within.reads()),
                  basis: policy.restricted ?? undefined,
                  handler: policy.name,
                  actor: context.actor,
                  read: async (reads) => {
                    within.read(
                      await readReturned({
                        persons: within.persons,
                        keys,
                        basis: policy.restricted ?? undefined,
                        reads,
                        letThrough,
                      }),
                    );
                  },
                }),
                {
                  event,
                  commands: reaction.commands,
                  idempotencyKey,
                  signal: reaction.signal,
                  forget: reaction.forget,
                },
              ),
            );
            await reaction.decided();
          },
          timeoutMs: config.forAggregate(policy.aggregate).policies.timeoutMs,
          subject: `policy ${policy.name}`,
          clock,
        });
      },
    });
    const basis = policy.restricted;
    try {
      await (basis === null
        ? handled
        : recorded(
            async (outcome, error) => {
              if (letThrough.size === 0) return;
              await recordAccess({
                operation: "policy",
                detail: { handler: policy.name },
                actor: context.actor,
                persons: [...letThrough],
                outcome,
                error,
                restricted: { basis, persons: [...letThrough] },
              });
            },
            () => handled,
          ));
    } catch (error) {
      reaction.abandon(error);
      throw error;
    }
  },
});
