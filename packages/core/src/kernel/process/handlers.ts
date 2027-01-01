import type { z } from "zod";
import type { KeyedPerson } from "../../adapter/storage/personal-key-store.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { ReactionDispatchResult } from "../../contracts/command.ts";
import { ValidationError, type ValidationIssue } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import { storedAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { CommandPipeline } from "../command/pipeline.ts";
import { createReactionCommands, type ReactionCommands } from "../command/reaction-commands.ts";
import { type RecordAccess, recorded } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import { movedIn, openedUnder, withoutRetained } from "../personal-data/event-store.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { personTouchedByEvent } from "../personal-data/persons.ts";
import { checkStatePerson } from "../personal-data/process-state.ts";
import { refuseRestrictedRead } from "../personal-data/refusal.ts";
import { readReturned } from "../personal-data/returned.ts";
import type { PersonalKeys } from "../personal-data/wrapped-keys.ts";
import { bindPorts } from "../ports/bind.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import { type Disclosures, openedOf } from "../recipients/gate.ts";
import { actedBy, causedBy } from "../shared/causation.ts";
import { deriveIdempotencyKey } from "../shared/idempotency-key.ts";
import { isRecord, mergeFields } from "../shared/merge-fields.ts";
import { withTimeout } from "../shared/timeout.ts";
import { withPorts } from "../shared/with-ports.ts";
import { concernsSomeone, type WorkVouch } from "../shared/work-vouch.ts";
import { ATTRIBUTES, actorAttribute, type TracerFunction, traced } from "../telemetry.ts";
import type { GivenEvent, UnitStores } from "../unit-of-work/unit-of-work.ts";
import type { ProcessRuntime } from "./build-processes.ts";
import { afterFrom, type Deadline } from "./deadlines.ts";
import {
  carriedState,
  instancePersonOf,
  type ProcessInstance,
  processAggregateType,
} from "./lifecycle.ts";
import { handlerOf } from "./routes.ts";
import { type DecidedOn, decided } from "./state-keys.ts";

export interface RunEventHandlerArgs {
  readonly process: ProcessRuntime;
  readonly event: StoredEvent;
  readonly instanceId: string;
  readonly instance: ProcessInstance;
  readonly attempt: number;
  /**
   * Set when a dead letter is retried, so the handler's `idempotencyKey` differs from the failed
   * run's.
   */
  readonly retryId?: string | undefined;
  /**
   * Who retries the dead letter, who then acts in place of the event's actor.
   */
  readonly actor?: string | undefined;
  /**
   * The unit of work the run's commands write to, to commit with the step that runs it.
   */
  readonly within: UnitStores;
}

export interface RunDeadlineHandlerArgs {
  readonly process: ProcessRuntime;
  readonly instanceId: string;
  readonly instance: ProcessInstance;
  readonly due: Deadline;
  readonly context: CausationContext;
  /**
   * The id the deadline's lifecycle event is written with: what the handler's commands are
   * caused by.
   */
  readonly causationId: string;
  readonly retryId?: string | undefined;
  /**
   * The name the deadline had when its scheduler entry was written, when state.upcast.ts renamed
   * it since: the `idempotencyKey` stays the one the attempts before the rename had.
   */
  readonly keyedAs?: string | undefined;
  readonly within: UnitStores;
}

/**
 * Handlers are bounded by the process's `handlerTimeoutMs`, and so are the commands they dispatch,
 * awaited or not. Each resolves to the state with the fields the handler
 * returned merged over it, validated by the process schema; a deadline's also to what its commands
 * decided. A run whose handler or one of whose commands fails, or that runs out of time, is
 * abandoned: its commands are refused from then on. A step on an instance whose state names a
 * person restricted as a whole, or whose event or state opens data a restriction covers, is
 * refused with `ProcessingRestrictedError` before its handler runs, as a command of theirs would
 * be, unless the process declares the basis it runs on as `restricted`.
 */
export interface ProcessHandlers {
  runEventHandler(args: RunEventHandlerArgs): Promise<object>;
  /**
   * Runs the handler of `due`, if it has one.
   */
  runDeadlineHandler(args: RunDeadlineHandlerArgs): Promise<DeadlineRun>;
}

export interface DeadlineRun {
  readonly state: object;
  readonly decided: readonly ReactionDispatchResult[];
}

export interface CreateProcessHandlersArgs {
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
   * The keys a step on restricted data reads the categories of, and what its ports return is read
   * under.
   */
  readonly keys: Pick<PersonalKeys, "find" | "heldAllOf" | "create">;
  readonly recordAccess: RecordAccess;
  readonly disclosures?: Disclosures | undefined;
  readonly returns?: PortReturns | undefined;
  readonly vouch?: Pick<WorkVouch, "work"> | undefined;
}

export interface CreateProcessHandlersFunction {
  (args: CreateProcessHandlersArgs): ProcessHandlers;
}

export const createProcessHandlers: CreateProcessHandlersFunction = ({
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
}) => {
  // Refused before the handler runs, unless the process declares the basis it runs on: then run,
  // and recorded however it settles when it let restricted data through.
  const restrictedStep = async <Result>(
    process: ProcessRuntime,
    actor: string | undefined,
    {
      given,
      ...reads
    }: {
      readonly opened: readonly KeyedPerson[];
      readonly touches: readonly string[];
      readonly given: readonly GivenEvent[];
    },
    within: UnitStores,
    step: (letThrough: Set<string>) => Promise<Result>,
  ): Promise<Result> => {
    if (concernsSomeone(reads)) within.given(given);
    const basis = process.restricted;
    // The restricted persons `basis` let the step read, its ports' answers included.
    const letThrough = new Set(
      await refuseRestrictedRead({
        persons: within.persons,
        keys,
        ...reads,
        basis: basis ?? undefined,
      }),
    );
    if (concernsSomeone(reads)) await vouch?.work();
    // Last of all, so that nothing is waited for between this and the handler.
    await within.standing();
    if (basis === null) return step(letThrough);
    return recorded(
      async (outcome, error) => {
        if (letThrough.size === 0) return;
        await recordAccess({
          operation: "process",
          detail: { handler: process.name },
          actor,
          persons: [...letThrough],
          outcome,
          error,
          restricted: { basis, persons: [...letThrough] },
        });
      },
      () => step(letThrough),
    );
  };

  const reactionFor = (
    process: ProcessRuntime,
    context: CausationContext,
    idempotencyKey: string,
    within: UnitStores,
    { carrier, event }: DecidedOn,
  ): ReactionCommands =>
    createReactionCommands({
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
      maxChainDepth: config.forAggregate(process.aggregate).policies.maxChainDepth,
      restricted: process.restricted,
      handler: process.name,
      recordAccess,
      moved: [
        ...(carrier === null ? [] : movedIn(carrier, process.personal ?? undefined)),
        ...(event === null ? [] : movedIn(event)),
      ],
    });

  const handlerArgs = (
    process: ProcessRuntime,
    reaction: ReactionCommands,
    idempotencyKey: string,
    triggeredAt: string,
    own: Readonly<Record<string, unknown>>,
    within: UnitStores,
    actor: string | undefined,
    letThrough: Set<string>,
  ): Record<string, unknown> =>
    withPorts(
      bindPorts({ disclosures, returns }, process.aggregate, process.ports, {
        opened: () => openedOf(within.reads()),
        basis: process.restricted ?? undefined,
        handler: process.name,
        actor,
        read: async (reads) => {
          within.read(
            await readReturned({
              persons: within.persons,
              keys,
              basis: process.restricted ?? undefined,
              reads,
              letThrough,
            }),
          );
        },
      }),
      {
        commands: reaction.commands,
        signal: reaction.signal,
        forget: reaction.forget,
        idempotencyKey,
        after: afterFrom(triggeredAt),
        ...own,
      },
    );

  const runOf = async <Result>(
    reaction: Pick<ReactionCommands, "abandon">,
    handle: () => Promise<Result>,
  ): Promise<Result> => {
    try {
      return await handle();
    } catch (error) {
      reaction.abandon(error);
      throw error;
    }
  };

  // Waits for every command the handler dispatched, awaited or not, before the step commits.
  const settled = async (
    reaction: Pick<ReactionCommands, "decided">,
    handle: () => unknown,
  ): Promise<{
    readonly returned: unknown;
    readonly decided: readonly ReactionDispatchResult[];
  }> => {
    const returned = await handle();
    return { returned, decided: await reaction.decided() };
  };

  const runEventHandler = ({
    process,
    event: delivered,
    instanceId,
    instance,
    attempt,
    retryId,
    actor,
    within,
  }: RunEventHandlerArgs): Promise<object> => {
    // What a forgetting kept reads as `null` to a process that declares no basis for it.
    const event = process.restricted === null ? withoutRetained(delivered) : delivered;
    within.read(openedUnder(event));
    within.read(instance.persons);
    const idempotencyKey = deriveIdempotencyKey({
      kind: "process",
      handler: process.identity,
      subject: event.id,
      retryId,
    });
    const context = { ...causedBy(event), ...actedBy(actor) };
    const reaction = reactionFor(process, context, idempotencyKey, within, {
      carrier: instance.carrier,
      event,
    });
    const statePerson = instancePersonOf(process, instanceId, instance);
    const eventPerson = personTouchedByEvent({ aggregates, event });
    return runOf(reaction, () =>
      restrictedStep(
        process,
        context.actor,
        {
          opened: [...openedUnder(event), ...instance.persons],
          touches: [statePerson, eventPerson].filter((person) => person !== null),
          given: [
            {
              event,
              stream: {
                aggregateType: storedAggregateType(aggregates, event.aggregateType),
                aggregateId: event.aggregateId,
              },
            },
            ...stateOf(process, instanceId, instance),
          ],
        },
        within,
        async (letThrough) => {
          const state = carriedState(instance);
          const { returned } = await traced({
            tracer,
            errorText: config.runtime.telemetry.errorText,
            name: `bounda.process ${process.name}`,
            attributes: {
              [ATTRIBUTES.process]: process.name,
              [ATTRIBUTES.eventId]: event.id,
              [ATTRIBUTES.eventType]: event.type,
              [ATTRIBUTES.aggregateType]: event.aggregateType,
              [ATTRIBUTES.aggregateId]: event.aggregateId,
              [ATTRIBUTES.correlationId]: event.metadata.correlationId,
              [ATTRIBUTES.attempt]: attempt,
              ...actorAttribute(context.actor),
            },
            run: () =>
              withTimeout({
                run: () =>
                  settled(reaction, () =>
                    handlerOf(
                      process,
                      event,
                    )?.(
                      handlerArgs(
                        process,
                        reaction,
                        idempotencyKey,
                        event.timestamp,
                        { event, state, aggregateId: instanceId },
                        within,
                        context.actor,
                        letThrough,
                      ),
                    ),
                  ),
                timeoutMs: process.handlerTimeoutMs,
                subject: `process ${process.name}`,
                clock,
              }),
          });
          return decided(validState(process, merged(state, returned), instanceId), {
            carrier: instance.carrier,
            event,
          });
        },
      ),
    );
  };

  const runDeadlineHandler = async ({
    process,
    instanceId,
    instance,
    due,
    context,
    causationId,
    retryId,
    keyedAs = due.field,
    within,
  }: RunDeadlineHandlerArgs): Promise<DeadlineRun> => {
    within.read(instance.persons);
    const statePerson = instancePersonOf(process, instanceId, instance);
    const reads = {
      opened: instance.persons,
      touches: statePerson === null ? [] : [statePerson],
      given: stateOf(process, instanceId, instance),
    };
    const atDeadline = { carrier: instance.carrier, event: null };
    const handler = process.deadlineHandlers[due.field];
    if (handler === undefined) {
      return restrictedStep(process, context.actor, reads, within, async () => ({
        state: decided(validState(process, carriedState(instance), instanceId), atDeadline),
        decided: [],
      }));
    }
    const idempotencyKey = deriveIdempotencyKey({
      kind: "process",
      handler: process.identity,
      subject: `${instanceId}:deadline:${keyedAs}:${new Date(due.at).toISOString()}`,
      retryId,
    });
    const reaction = reactionFor(
      process,
      { ...context, causationId, depth: 0 },
      idempotencyKey,
      within,
      atDeadline,
    );
    return runOf(reaction, () =>
      restrictedStep(process, context.actor, reads, within, async (letThrough) => {
        const state = carriedState(instance);
        const { returned, decided: dispatched } = await traced({
          tracer,
          errorText: config.runtime.telemetry.errorText,
          name: `bounda.process ${process.name} at ${due.field}`,
          attributes: {
            [ATTRIBUTES.process]: process.name,
            [ATTRIBUTES.aggregateType]: process.aggregate,
            [ATTRIBUTES.aggregateId]: instanceId,
            [ATTRIBUTES.correlationId]: context.correlationId,
            ...actorAttribute(context.actor),
          },
          run: () =>
            withTimeout({
              run: () =>
                settled(reaction, () =>
                  handler(
                    handlerArgs(
                      process,
                      reaction,
                      idempotencyKey,
                      due.at,
                      { state, aggregateId: instanceId },
                      within,
                      context.actor,
                      letThrough,
                    ),
                  ),
                ),
              timeoutMs: process.handlerTimeoutMs,
              subject: `process ${process.name} at ${due.field}`,
              clock,
            }),
        });
        return {
          state: decided(validState(process, merged(state, returned), instanceId), atDeadline),
          decided: dispatched,
        };
      }),
    );
  };

  return { runEventHandler, runDeadlineHandler };
};

// A field left `undefined` keeps its value instead of falling back to its default. What is not an
// object goes on as returned, for `validState` to refuse.
// The event the state a handler is given was read from.
const stateOf = (
  process: ProcessRuntime,
  instanceId: string,
  { carrier }: ProcessInstance,
): readonly GivenEvent[] =>
  carrier === null
    ? []
    : [
        {
          event: carrier,
          stream: { aggregateType: processAggregateType(process.name), aggregateId: instanceId },
        },
      ];

const merged = (state: object, returned: unknown): unknown =>
  returned === undefined ? state : isRecord(returned) ? mergeFields(state, returned) : returned;

const issuesOf = (error: z.ZodError): ValidationIssue[] =>
  error.issues.map((issue) => ({
    path: issue.path.filter((segment): segment is string | number => typeof segment !== "symbol"),
    message: issue.message,
  }));

export interface ValidStateFunction {
  (
    process: Pick<ProcessRuntime, "name" | "stateSchema" | "personal">,
    state: unknown,
    instanceId: string,
  ): object;
}

// A personal value with nobody named to seal it under fails the step here, as a handler's own
// mistake, rather than at the commit.
export const validState: ValidStateFunction = (process, state, instanceId) => {
  if (process.stateSchema === null) {
    if (isRecord(state)) return state;
    throw new ValidationError(`Process ${process.name} returned a state that is not an object`, [
      { path: [], message: "Return the fields that change, or nothing" },
    ]);
  }
  const parsed = process.stateSchema.safeParse(state);
  if (parsed.success) {
    const data = parsed.data as Readonly<Record<string, unknown>>;
    if (process.personal !== null) {
      checkStatePerson({ process: process.name, marks: process.personal, state: data, instanceId });
    }
    return data;
  }
  throw new ValidationError(
    `Process ${process.name} returned a state its schema refuses`,
    issuesOf(parsed.error),
  );
};

export interface LoadedStateFunction {
  (
    process: Pick<ProcessRuntime, "name" | "stateSchema">,
    stored: object,
    instanceId: string,
  ): Pick<ProcessInstance, "state" | "refused">;
}

// Parsed as a handler's return is, so the handler gets what its type promises, but with no check
// of whom the state names: a handler may still name the person a later schema asks for.
export const loadedState: LoadedStateFunction = (process, stored, instanceId) => {
  if (process.stateSchema === null) return { state: {}, refused: null };
  const parsed = process.stateSchema.safeParse(stored);
  if (parsed.success) return { state: parsed.data as object, refused: null };
  return {
    state: stored,
    refused: {
      error: new ValidationError(
        `Process ${process.name} loaded a state for ${instanceId} its schema refuses`,
        issuesOf(parsed.error),
      ),
    },
  };
};
