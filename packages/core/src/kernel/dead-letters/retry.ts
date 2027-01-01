import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import {
  DeadLetterNotRetriableError,
  DeadLetterSettledError,
  NotFoundError,
} from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import { currentAggregateType } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { CommandPipeline } from "../command/pipeline.ts";
import { letterCommandOf, type StoredCommands, upcastCommand } from "../command/stored-commands.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import { eventReadings } from "../events/event-readings.ts";
import { movedInCommand } from "../personal-data/command-shapes.ts";
import { openCommandPayload } from "../personal-data/commands.ts";
import { commandPlaces } from "../personal-data/places.ts";
import type { PoliciesRuntime } from "../policy/build-policies.ts";
import type { PolicyExecutor } from "../policy/executor.ts";
import type { ProcessDeadLetters } from "../process/dead-letter-retry.ts";
import { PROCESS_DEADLINE_COMMAND } from "../process/deadlines.ts";
import type { RecipientNotices } from "../recipients/notices.ts";
import { startedBy } from "../shared/causation.ts";
import { runtimeText } from "../shared/runtime-text.ts";
import { commitWork, type UnitOfWork } from "../unit-of-work/unit-of-work.ts";

/**
 * What `DeadLetters.retry` and the worker's retry of a restricted person's letters share.
 */
export interface DeadLetterRetry {
  /**
   * Runs the failed handler the letter records once more and marks the letter `retried`, as
   * `DeadLetters.retry` describes, for a letter read as `failed`. Rejects as it does, without
   * running anything, when the app cannot retry it, and with the handler's error when it fails
   * again, the letter left `failed`. `actor` is who retries, who acts in what the run writes.
   */
  retry(letter: StoredDeadLetter, actor?: string): Promise<void>;
}

export interface CreateDeadLetterRetryArgs {
  readonly storage: AppStorage;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly pipeline: CommandPipeline;
  /**
   * What a scheduled command's letter filed under a former name, or in an older schema version,
   * runs as.
   */
  readonly storedCommands: StoredCommands;
  readonly policies: PoliciesRuntime;
  readonly policyExecutor: PolicyExecutor;
  readonly processes: ProcessDeadLetters;
  /**
   * What tells a recipient again.
   */
  readonly notices: RecipientNotices;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

export interface CreateDeadLetterRetryFunction {
  (args: CreateDeadLetterRetryArgs): DeadLetterRetry;
}

interface LetterUnits {
  settled(letter: StoredDeadLetter, run: (unit: UnitOfWork) => Promise<void>): Promise<void>;
  eventOf(letter: StoredDeadLetter): Promise<StoredEvent>;
}

const letterUnits = (
  storage: AppStorage,
  aggregates: Pick<AggregatesRuntime, "byName">,
  config: ResolvedConfig,
  clock: Clock,
): LetterUnits => ({
  // The retry's writes and the letter's new status, together or not at all. A retry that
  // another one settled first writes nothing, and does not run again after a conflict.
  settled: (letter, run) =>
    commitWork({
      storage,
      concurrencyRetries: config.runtime.commands.concurrencyRetries,
      work: async (unit) => {
        await run(unit);
        await unit.deadLetterStore.updateStatus(letter.id, "retried", clock.now());
      },
      beforeRerun: async () => {
        const current = await storage.deadLetterStore.get(letter.id);
        if (current?.status !== "failed") throw new DeadLetterSettledError({ id: letter.id });
      },
    }),
  eventOf: async (letter) => {
    const event = await storage.eventStore.readOne({
      aggregateType: letter.aggregateType,
      aggregateId: letter.aggregateId,
      eventId: letter.eventId,
    });
    if (event === null) {
      const aggregateType = currentAggregateType({ aggregates }, letter.aggregateType);
      throw runtimeText(
        new NotFoundError(
          `Event ${letter.eventId} of ${aggregateType}:${letter.aggregateId} not found`,
        ),
      );
    }
    return event;
  },
});

const retryNotice = (
  { settled, eventOf }: LetterUnits,
  notices: RecipientNotices,
  letter: StoredDeadLetter,
  retryId: string,
  actor: string | undefined,
): Promise<void> =>
  eventOf(letter).then((event) =>
    settled(letter, (unit) =>
      notices.run({
        recipient: letter.handler,
        event,
        attempt: letter.attempts + 1,
        retryId,
        actor,
        within: unit,
      }),
    ),
  );

export interface CreateRecipientLetterRetryArgs {
  readonly storage: AppStorage;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly notices: RecipientNotices;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
}

export interface CreateRecipientLetterRetryFunction {
  (args: CreateRecipientLetterRetryArgs): DeadLetterRetry;
}

/**
 * The retry of an app whose tenant was forgotten: a recipient's notice is told again, any other
 * letter is refused, since nothing it would run serves the tenant any more.
 */
export const createRecipientLetterRetry: CreateRecipientLetterRetryFunction = ({
  storage,
  aggregates,
  notices,
  config,
  ids,
  clock,
}) => {
  const units = letterUnits(storage, aggregates, config, clock);
  return {
    retry: async (letter, actor) => {
      if (letter.kind !== "recipient") {
        throw runtimeText(
          new DeadLetterNotRetriableError(
            `Dead letter "${letter.id}" is not a recipient's notice, and the tenant was forgotten`,
          ),
        );
      }
      await retryNotice(units, notices, letter, ids.next(), actor);
    },
  };
};

/**
 * A retry bypasses the inbox ledger on purpose: the ledger already says the handler ran, and
 * whoever retries is asking for another run.
 */
export const createDeadLetterRetry: CreateDeadLetterRetryFunction = ({
  storage,
  aggregates,
  pipeline,
  storedCommands,
  policies,
  policyExecutor,
  processes,
  notices,
  config,
  ids,
  clock,
}) => {
  const units = letterUnits(storage, aggregates, config, clock);
  const { settled, eventOf } = units;

  const retryPolicy = async (
    letter: StoredDeadLetter,
    retryId: string,
    actor: string | undefined,
  ): Promise<void> => {
    const policy = policies.byName[letter.handler];
    if (policy === undefined) {
      throw runtimeText(
        new DeadLetterNotRetriableError(`Policy "${letter.handler}" is no longer in the registry`),
      );
    }
    const event = await eventOf(letter);
    if (event.aggregateType !== policy.source || !policy.on.includes(event.type)) {
      throw runtimeText(
        new DeadLetterNotRetriableError(
          `Policy "${policy.name}" no longer handles ${event.aggregateType}.${event.type}`,
        ),
      );
    }
    const reading = eventReadings({ aggregates, event, read: storage.eventStore.readOne });
    await settled(letter, async (unit) =>
      policyExecutor.run({
        policy,
        event: await reading(),
        attempt: letter.attempts + 1,
        retryId,
        actor,
        within: unit,
      }),
    );
  };

  const retryScheduled = async (
    letter: StoredDeadLetter,
    actor: string | undefined,
  ): Promise<void> => {
    const stored = letterCommandOf(letter);
    const of = await storedCommands.of(stored);
    if (of === undefined) {
      throw runtimeText(
        new DeadLetterNotRetriableError(
          `Command "${letter.eventType}" is no longer in the registry`,
        ),
      );
    }
    const { payload, forgotten, opened, envelopes } = await openCommandPayload({
      payload: letter.payload,
      places: commandPlaces(stored),
      keys: storage.personalKeys,
    });
    if (forgotten) {
      throw runtimeText(
        new DeadLetterNotRetriableError(
          `Command "${of.command.type}" holds personal data of a person forgotten since`,
        ),
      );
    }
    const context = { ...startedBy(ids.next(), actor), causationId: letter.id };
    await settled(letter, async (unit) => {
      unit.read(letter.persons ?? []);
      await pipeline.dispatchUnattended({
        type: of.command.type,
        payload: upcastCommand({ of, stored, payload }),
        opened,
        moved: movedInCommand({ of, stored, payload, envelopes }),
        context,
        within: unit,
      });
    });
  };

  // Resolves to whether the letter still has to be marked retried: a policy, scheduled command
  // or follow-up retry marks it in its own unit; any other process retry leaves it for after the
  // drain.
  const run = async (
    letter: StoredDeadLetter,
    retryId: string,
    actor: string | undefined,
  ): Promise<boolean> => {
    switch (letter.kind) {
      case "policy":
        await retryPolicy(letter, retryId, actor);
        return false;
      case "process":
        if (letter.eventType === PROCESS_DEADLINE_COMMAND) {
          await processes.retryDeadline({
            payload: { process: letter.handler, aggregateId: letter.aggregateId },
            context: { ...startedBy(ids.next(), actor), causationId: letter.id },
            retryId,
            letter: letter.id,
          });
          return true;
        }
        return !(await processes.retry({
          process: letter.handler,
          event: await eventOf(letter),
          instanceId: letter.instanceId,
          retryId,
          letter: letter.id,
          actor,
        }));
      case "scheduled":
        await retryScheduled(letter, actor);
        return false;
      case "recipient":
        await retryNotice(units, notices, letter, retryId, actor);
        return false;
      default:
        // Stores cast the stored kind, so a row no release writes still reaches here.
        throw runtimeText(
          new DeadLetterNotRetriableError(
            `Dead letter "${letter.id}" has an unknown kind "${String(letter.kind satisfies never)}"`,
          ),
        );
    }
  };

  return {
    retry: async (letter, actor) => {
      if (await run(letter, ids.next(), actor)) {
        await storage.deadLetterStore.updateStatus(letter.id, "retried", clock.now());
      }
    },
  };
};
