import type { DeadLetterKind } from "../../adapter/storage/dead-letter-store.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { CommandPipeline } from "../command/pipeline.ts";
import { createDeadLetterRetention, type DeadLetterRetention } from "../dead-letters/retention.ts";
import { createDeadLetterRetry, type DeadLetterRetry } from "../dead-letters/retry.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { PoliciesRuntime } from "../policy/build-policies.ts";
import type { PolicyExecutor } from "../policy/executor.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { ProcessRunner } from "../process/runner.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import type { RecipientNotices } from "../recipients/notices.ts";

export interface CreateDeadLetterHandlingArgs {
  readonly storage: AppStorage;
  readonly written: GuardedStorage;
  readonly pipeline: CommandPipeline;
  readonly aggregates: AggregatesRuntime;
  readonly policies: PoliciesRuntime;
  readonly policyExecutor: PolicyExecutor;
  readonly processRunner: ProcessRunner;
  readonly processes: ProcessesRuntime;
  readonly recipients: RecipientsRuntime;
  readonly notices: RecipientNotices;
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface DeadLetterHandling {
  readonly retries: DeadLetterRetry;
  readonly letterRetention: DeadLetterRetention;
}

export interface CreateDeadLetterHandlingFunction {
  (args: CreateDeadLetterHandlingArgs): DeadLetterHandling;
}

export const createDeadLetterHandling: CreateDeadLetterHandlingFunction = ({
  storage,
  written,
  pipeline,
  aggregates,
  policies,
  policyExecutor,
  processRunner: processes,
  processes: processDefinitions,
  recipients,
  notices,
  recordAccess,
  config,
  ids,
  clock,
  logger,
}) => {
  const retries = createDeadLetterRetry({
    storage,
    pipeline,
    aggregates,
    policies,
    policyExecutor,
    processes,
    notices,
    config,
    ids,
    clock,
  });
  const handlersOf: Readonly<Record<DeadLetterKind, Readonly<Record<string, unknown>>>> = {
    policy: policies.byName,
    process: processDefinitions.byName,
    scheduled: aggregates.commandsByType,
    recipient: recipients.byPort,
  };
  const letterRetention = createDeadLetterRetention({
    store: written.deadLetterStore,
    checkpoints: written.checkpointStore,
    persons: storage.persons,
    keys: storage.personalKeys,
    // A kind no release writes, cast by a store, has no handler.
    handles: (kind, handler) => handlersOf[kind]?.[handler] !== undefined,
    retentionMs: config.runtime.deadLetters.retentionMs,
    clock,
    logger,
    recordAccess,
  });
  return { retries, letterRetention };
};
