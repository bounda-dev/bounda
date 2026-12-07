import type { DeclaredRecipient } from "../../adapter/storage/recipient-store.ts";
import type { ErrorText, ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { CommandRejection } from "../../contracts/command.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AggregateLoader } from "../aggregate/load-aggregate.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { type CommandPipeline, createCommandPipeline } from "../command/pipeline.ts";
import { createDeadLetterRetry, type DeadLetterRetry } from "../dead-letters/retry.ts";
import type { Subscriber } from "../dispatch/delivery.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import { createEarlierAnswers, type EarlierAnswers } from "../personal-data/earlier-answers.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { marksFingerprint } from "../personal-data/resealing.ts";
import { buildPolicies, type PoliciesRuntime } from "../policy/build-policies.ts";
import { createPolicyExecutor, type PolicyExecutor } from "../policy/executor.ts";
import { createPolicySubscriber } from "../policy/runner.ts";
import type { ModulePorts } from "../ports/ports.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { createProcessRunner, type ProcessRunner } from "../process/runner.ts";
import { buildQueries } from "../query/build-queries.ts";
import {
  type CreateQueryRunnerArgs,
  createQueryRunner,
  type QueryRunner,
  type QueryVouch,
} from "../query/runner.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import { createDisclosures, type Disclosures } from "../recipients/gate.ts";
import {
  createRecipientSubscriber,
  type RecipientDelivery,
  type RecipientNotices,
} from "../recipients/notices.ts";
import type { PendingRetries } from "../shared/pending-retries.ts";
import type { TracerFunction } from "../telemetry.ts";

export interface CreateRunnersArgs {
  readonly registry: Registry;
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly readModels: ReadModelsRuntime;
  readonly readModelPorts: ModulePorts;
  readonly loader: AggregateLoader;
  readonly storage: AppStorage;
  readonly sealing: CreateQueryRunnerArgs["sealing"];
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly declaredRecipients: readonly DeclaredRecipient[];
  readonly returns: PortReturns;
  readonly notices: RecipientNotices;
  readonly delivery: RecipientDelivery;
  readonly intentions: ForgetIntentions;
  // Where a subscriber's checkpoint stands, as the dispatcher reads it.
  readonly standing: (subscriber: string) => Promise<number>;
  readonly vouch: QueryVouch;
  // One list per `runUntilIdle` under way.
  readonly observers: ReadonlySet<CommandRejection[]>;
  readonly pendingRetries: PendingRetries;
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface Runners {
  readonly disclosures: Disclosures | undefined;
  // The fingerprint of what the code marks personal, `null` when it marks nothing.
  readonly marks: string | null;
  readonly earlierAnswers: EarlierAnswers;
  readonly pipeline: CommandPipeline;
  readonly queryRunner: QueryRunner;
  readonly processes: ProcessRunner;
  readonly policies: PoliciesRuntime;
  readonly policyExecutor: PolicyExecutor;
  // The reactive subscribers that have something to follow.
  readonly following: readonly Subscriber[];
  readonly retries: DeadLetterRetry;
}

export interface CreateRunnersFunction {
  (args: CreateRunnersArgs): Runners;
}

export const createRunners: CreateRunnersFunction = ({
  registry,
  aggregates,
  processes: processDefinitions,
  readModels,
  readModelPorts,
  loader,
  storage,
  sealing,
  categories: personalCategories,
  recipients,
  declaredRecipients,
  returns,
  notices,
  delivery,
  intentions,
  standing,
  vouch,
  observers,
  pendingRetries,
  recordAccess,
  config,
  ids,
  clock,
  logger,
  errorText,
  tracer: appTracer,
}) => {
  const disclosures =
    recipients.all.length === 0
      ? undefined
      : createDisclosures({ recipients, storage, intentions, recordAccess, clock });
  const marks = marksFingerprint({ aggregates, processes: processDefinitions });
  const earlierAnswers = createEarlierAnswers({ storage, atRest: storage.atRest, clock });
  const pipeline = createCommandPipeline({
    tracer: appTracer,
    aggregates,
    loader,
    storage,
    config,
    ids,
    clock,
    logger,
    recordAccess,
    disclosures,
    returns,
    marks,
    earlierAnswers,
    onRejection: (rejection) => {
      for (const observed of observers) observed.push(rejection);
    },
  });
  const queryRunner = createQueryRunner({
    tracer: appTracer,
    queries: buildQueries({ readModels }),
    readModels,
    sealing,
    ports: readModelPorts,
    recordAccess,
    errorText,
    disclosures,
    returns,
    persons: storage.persons,
    standing,
    vouch,
  });
  const processes = createProcessRunner({
    tracer: appTracer,
    processes: processDefinitions,
    aggregates,
    pipeline,
    storage,
    config,
    personalCategories,
    recipients,
    ids,
    clock,
    pendingRetries,
    logger,
    intentions,
    recordAccess,
    disclosures,
    returns,
  });
  const policies = buildPolicies({ registry, aggregates });
  const policyExecutor = createPolicyExecutor({
    tracer: appTracer,
    aggregates,
    pipeline,
    config,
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
  });
  const reactive = [
    {
      subscriber: createPolicySubscriber({
        policies,
        aggregates,
        executor: policyExecutor,
        storage,
        config,
        clock,
        pendingRetries,
        logger,
      }),
      following: policies.all.length > 0,
    },
    { subscriber: processes, following: processDefinitions.all.length > 0 },
    // Kept while the store remembers any recipient, declared or not: what a port removed is told
    // of still reaches its dead letters.
    {
      subscriber: createRecipientSubscriber({ recipients, delivery, storage }),
      following: declaredRecipients.length > 0,
    },
  ];
  const following = reactive.filter((entry) => entry.following).map((entry) => entry.subscriber);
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
  return {
    disclosures,
    marks,
    earlierAnswers,
    pipeline,
    queryRunner,
    processes,
    policies,
    policyExecutor,
    following,
    retries,
  };
};
