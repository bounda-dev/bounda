import type { Clock } from "../../contracts/clock.ts";
import type {
  DispatchResult,
  ReactionDispatchResult,
  RejectedDispatch,
} from "../../contracts/command.ts";
import { BoundaError, ChainDepthExceededError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { CausationContext } from "../../contracts/metadata.ts";
import type { CallOutcome, ForgetAccess } from "../../modules/audit.ts";
import type { ForgetOptions, RestrictionBasis } from "../../modules/personal-data.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { keepingOf } from "../personal-data/accepted-declaration.ts";
import { checked, type RecordAccess } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import {
  forgetReasonOf,
  forgetScopeOf,
  forgettingDetail,
  forgetWithin,
  logForgotten,
  STALE_INTENTION,
} from "../personal-data/forget.ts";
import type { ForgetIntention, ForgetIntentions } from "../personal-data/intention.ts";
import type { MovedValue } from "../personal-data/moved-values.ts";
import { opensRequested, refuseRestrictedForget } from "../personal-data/refusal.ts";
import { checkPersonId } from "../personal-data/transact.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import { createReactionCommandIds } from "../shared/idempotency-key.ts";
import { errorDetails } from "../shared/retry.ts";
import type { BeforeCommitStores, UnitStores } from "../unit-of-work/unit-of-work.ts";
import { type CommandsFacadeRuntime, createCommandsFacade } from "./facade.ts";
import type { CommandPipeline } from "./pipeline.ts";

/**
 * Thrown by a command a handler dispatches after its run was abandoned, or that was still running
 * when it was; `cause` is why the run was abandoned.
 */
export class ReactionAbandonedError extends BoundaError {
  constructor(reason: unknown) {
    super(
      "REACTION_ABANDONED",
      `The run that dispatched this command was abandoned: ${errorDetails(reason).message}`,
      { cause: reason },
    );
  }
}

/**
 * Thrown by a command a handler dispatches once its run has finished, from a timer or a promise it
 * left behind: the run's unit of work no longer takes its commands, whether it committed or not.
 */
export class ReactionFinishedError extends BoundaError {
  readonly command: string;

  constructor(
    command: string,
    message = `Command ${command} was dispatched after its run had finished: dispatch commands while the handler runs`,
  ) {
    super("REACTION_FINISHED", message);
    this.command = command;
  }
}

/**
 * The commands of one run of a policy or process handler.
 */
export interface ReactionCommands {
  readonly commands: CommandsFacadeRuntime<ReactionDispatchResult>;
  /**
   * Aborted when the run is abandoned, so the handler can stop what it still does outside.
   */
  readonly signal: AbortSignal;
  /**
   * Forgets the person when the run's attempt commits, in its transaction: once however often the
   * attempt runs, and once for a person named twice. Its intention goes to the forget ledger just
   * before the transaction opens, so an attempt whose transaction then fails leaves it for the
   * next reconciliation, which commits it unless the person was restricted since. Refused with
   * `ProcessingRestrictedError`, which fails the run as a command's refusal does, while a
   * restriction `restricted` does not open covers it.
   */
  forget(personId: string, options?: ForgetOptions): Promise<void>;
  /**
   * What the run's commands decided, in the order they finished, once every dispatch, awaited by
   * the handler or not, has settled; rejects with the first that failed. The run awaits it before
   * its attempt commits, so a dispatch the handler did not await still counts. Once it settles,
   * later dispatches are refused.
   */
  decided(): Promise<readonly ReactionDispatchResult[]>;
  /**
   * Ends a run that failed or timed out: `signal` aborts, which stops the commands still running,
   * and later dispatches are refused. Nothing is undone, since the run's unit of work is never
   * committed.
   */
  abandon(reason: unknown): void;
}

// A forgetting the run asked for, as its commit starts.
interface PlannedForget {
  readonly refuse: () => Promise<void>;
  readonly intend: (storage: BeforeCommitStores) => Promise<void>;
}

export interface CreateReactionCommandsArgs {
  readonly aggregates: AggregatesRuntime;
  readonly pipeline: CommandPipeline;
  /**
   * The context of what the handler reacts to; its commands go one causal hop deeper.
   */
  readonly context: CausationContext;
  readonly idempotencyKey: string;
  /**
   * The run's unit of work: its commands write there, to commit with the attempt.
   */
  readonly within: UnitStores;
  /**
   * Where a command dispatched once the run has finished is reported, and a person forgotten.
   */
  readonly logger: Logger;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly intentions: ForgetIntentions;
  /**
   * How deep a `forget` may go, which no pipeline checks for it as it does for a command.
   */
  readonly maxChainDepth: number;
  readonly personalCategories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  /**
   * How many events a `forget` reads at once.
   */
  readonly batchSize: number;
  /**
   * The basis the module declares it processes restricted data on, which its commands carry as
   * `processRestricted` unless a dispatch names its own.
   */
  readonly restricted?: RestrictionBasis | null;
  /**
   * The policy's or process's key, which the access log names as whoever called `forget`.
   */
  readonly handler: string;
  readonly recordAccess: RecordAccess;
  /**
   * What the run read of fields that moved to another category, which its commands may pass on.
   */
  readonly moved?: readonly MovedValue[];
}

export interface CreateReactionCommandsFunction {
  (args: CreateReactionCommandsArgs): ReactionCommands;
}

const decided = (result: DispatchResult | RejectedDispatch): ReactionDispatchResult => {
  if ("rejected" in result) return result;
  if (result.scheduled) return { rejected: false, ...result };
  const { position: _position, ...decision } = result;
  return { rejected: false, ...decision };
};

export const createReactionCommands: CreateReactionCommandsFunction = ({
  aggregates,
  pipeline,
  context,
  idempotencyKey,
  within,
  logger,
  ids,
  clock,
  intentions,
  maxChainDepth,
  personalCategories,
  recipients,
  batchSize,
  restricted,
  handler: handlerKey,
  recordAccess,
  moved,
}) => {
  const commandIds = createReactionCommandIds(idempotencyKey);
  const forgetting = new Set<string>();
  const planned: PlannedForget[] = [];
  // What `forget` threw that fails the run whatever the handler does with it.
  const failedForgets = new Set<unknown>();
  const handler = new AbortController();
  // A second signal, so the commands are refused with the reason wrapped while the handler's
  // signal carries it as it is.
  const abandoned = new AbortController();
  // A dispatch the handler does not await would leave its failure unhandled, and Node ends the
  // process on that. Each is marked handled when it is made, and `decided` reports the failure, or
  // the logger the refusal of one made once the run was abandoned or had finished; the handler
  // still sees either through its own await.
  const dispatched = new Set<Promise<unknown>>();
  const results: ReactionDispatchResult[] = [];
  let failure: { readonly error: unknown } | undefined;
  let finished = false;
  const refuse = (
    level: "warn" | "error",
    message: string,
    type: string,
    error: unknown,
  ): Promise<never> => {
    logger[level](message, {
      command: type,
      correlationId: context.correlationId,
      causationId: context.causationId,
    });
    const refused = Promise.reject(error);
    refused.catch(() => undefined);
    return refused;
  };
  const commands = createCommandsFacade({
    aggregates,
    dispatch: (command) => {
      // An abandoned run's failure is reported on its own, and the run retried or dead-lettered;
      // nothing else reports what a finished run refuses, and it is lost.
      if (abandoned.signal.aborted) {
        return refuse(
          "warn",
          "command dispatched after its run was abandoned; refused",
          command.type,
          abandoned.signal.reason,
        );
      }
      if (finished) {
        return refuse(
          "error",
          "command dispatched after its run had finished; refused",
          command.type,
          new ReactionFinishedError(command.type),
        );
      }
      const dispatch = (async () => {
        const result = decided(
          await pipeline.dispatchUnattended({
            ...command,
            // A delayed command runs later, when the basis given now may no longer hold.
            ...(restricted === null ||
            restricted === undefined ||
            command.options?.delay !== undefined
              ? {}
              : { options: { processRestricted: restricted, ...command.options } }),
            context: { ...context, depth: context.depth + 1 },
            commandId: commandIds(
              aggregates.commandsByType[command.type]?.command.identity ?? command.type,
            ),
            within,
            moved,
            signal: abandoned.signal,
          }),
        );
        results.push(result);
        return result;
      })();
      // A command the handler withdrew with its own signal is not a failure of the run.
      const withdrawal = command.options?.signal;
      dispatch.catch((error: unknown) => {
        if (withdrawal?.aborted && error === withdrawal.reason) return;
        failure ??= { error };
      });
      dispatched.add(dispatch);
      return dispatch;
    },
  });
  const forget: ReactionCommands["forget"] = async (personId, options) => {
    const record = (outcome: CallOutcome, error: unknown, detail: ForgetAccess["detail"]) =>
      recordAccess({
        operation: "forget",
        detail,
        actor: context.actor,
        persons: [],
        personCount: detail === null ? 0 : 1,
        outcome,
        error,
      });
    // The run's commit forgets, so a call either is refused or forgets once the run commits.
    const { scope, reason, depth } = await checked(
      (outcome, error) => record(outcome, error, null),
      () => {
        checkPersonId(personId, "forget");
        const scope = forgetScopeOf({ categories: personalCategories, options });
        const reason = forgetReasonOf(options);
        if (abandoned.signal.aborted) throw abandoned.signal.reason;
        if (finished) {
          throw new ReactionFinishedError(
            "forget",
            "forget was called after its run had finished: call it while the handler runs",
          );
        }
        const depth = context.depth + 1;
        if (depth > maxChainDepth) throw new ChainDepthExceededError(depth, maxChainDepth);
        return { scope, reason, depth };
      },
    );
    const basis = restricted ?? undefined;
    const refuseHeld = (persons: Pick<UnitStores["persons"], "restrictions">) =>
      refuseRestrictedForget({
        persons,
        personId,
        categories: scope.kind === "categories" ? scope.categories : null,
        reason,
        basis,
      });
    await checked(
      (outcome, error) => record(outcome, error, null),
      () => refuseHeld(within.persons),
    ).catch((error: unknown) => {
      failure ??= { error };
      failedForgets.add(error);
      throw error;
    });
    const asked = JSON.stringify([personId, scope, reason]);
    if (forgetting.has(asked)) return;
    forgetting.add(asked);
    let intention: ForgetIntention | undefined;
    if (planned.length === 0) {
      within.beforeCommit(async (storage) => {
        // A restriction made while the handler ran is met before the ledger takes the intention of
        // any: the run forgets all it asked for or none.
        for (const { refuse } of planned) await refuse();
        for (const { intend } of planned) await intend(storage);
      });
    }
    planned.push({
      refuse: () => refuseHeld(within.persons),
      intend: async (storage) => {
        intention = await intentions.intend({
          personId,
          reason,
          scope,
          ends: (await keepingOf(storage, personalCategories)).ends(reason),
          keys: storage.personalKeys,
          actor: context.actor,
          waitsForLift: !opensRequested(basis),
        });
      },
    });
    within.atCommit(async (transaction) => {
      // One made since is met here. The ledger keeps the intention, which says it waits, so no
      // reconciliation commits it meanwhile.
      await refuseHeld(transaction.persons);
      const intended = intention as ForgetIntention;
      const forget = (named: ForgetIntention) =>
        forgetWithin({
          transaction,
          ids,
          clock,
          personId,
          intention: named,
          context: { ...context, depth },
          categories: personalCategories,
          recipients,
          scope,
          batchSize,
        });
      // A key given after the intention goes too, and what a move ended under one since is not
      // told: the commit is one, and a run whose commit fails is delivered again, with an
      // intention that names both.
      let outcome = await forget(intended);
      if (outcome === STALE_INTENTION)
        outcome = await forget({ ...intended, fingerprints: undefined });
      if (outcome === STALE_INTENTION) return;
      const forgotten = outcome;
      within.afterCommit(async () => {
        if (!("held" in forgotten)) logForgotten(logger, forgotten);
        const event = "held" in forgotten ? forgotten.held : forgotten.event;
        // The run committed: a record the hook fails to take is logged, and the run stands.
        await record("ok", undefined, forgettingDetail(event, handlerKey)).catch(() => undefined);
      });
    });
  };
  return {
    commands,
    signal: handler.signal,
    forget: (personId, options) => {
      const forgetting = forget(personId, options);
      const answer = forgetting.then(() => undefined);
      // A handler that neither awaits it nor lets its failure through still fails, as with a
      // command.
      forgetting.catch((error: unknown) => {
        if (failedForgets.has(error)) answer.catch(() => undefined);
      });
      dispatched.add(forgetting);
      return answer;
    },
    decided: async () => {
      for (let settled = 0; settled < dispatched.size; ) {
        settled = dispatched.size;
        await Promise.allSettled(dispatched);
      }
      finished = true;
      if (failure !== undefined) throw failure.error;
      return [...results];
    },
    abandon: (reason) => {
      abandoned.abort(new ReactionAbandonedError(reason));
      handler.abort(reason);
    },
  };
};
