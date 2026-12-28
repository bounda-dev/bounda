import type { DeclaredRecipient } from "../../adapter/storage/recipient-store.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { Registry } from "../../modules/registry.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { CommandPipeline } from "../command/pipeline.ts";
import type { Subscriber } from "../dispatch/delivery.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { buildPolicies, type PoliciesRuntime } from "../policy/build-policies.ts";
import { createPolicyExecutor, type PolicyExecutor } from "../policy/executor.ts";
import { createPolicySubscriber } from "../policy/runner.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { createProcessRunner, type ProcessRunner } from "../process/runner.ts";
import type { RecipientsRuntime } from "../recipients/build.ts";
import type { Disclosures } from "../recipients/gate.ts";
import { createRecipientSubscriber, type RecipientDelivery } from "../recipients/notices.ts";
import type { PendingRetries } from "../shared/pending-retries.ts";
import type { WorkVouch } from "../shared/work-vouch.ts";
import type { TracerFunction } from "../telemetry.ts";

export interface CreateReactionsArgs {
  readonly registry: Registry;
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly pipeline: CommandPipeline;
  readonly storage: AppStorage;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly declaredRecipients: readonly DeclaredRecipient[];
  readonly returns: PortReturns;
  readonly disclosures: Disclosures | undefined;
  readonly vouch: WorkVouch;
  readonly delivery: RecipientDelivery;
  readonly intentions: ForgetIntentions;
  readonly pendingRetries: PendingRetries;
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly tracer: TracerFunction;
}

export interface Reactions {
  readonly processes: ProcessRunner;
  readonly policies: PoliciesRuntime;
  readonly policyExecutor: PolicyExecutor;
  // The reactive subscribers that have something to follow.
  readonly following: readonly Subscriber[];
}

export interface CreateReactionsFunction {
  (args: CreateReactionsArgs): Reactions;
}

export const createReactions: CreateReactionsFunction = ({
  registry,
  aggregates,
  processes: processDefinitions,
  pipeline,
  storage,
  categories: personalCategories,
  recipients,
  declaredRecipients,
  returns,
  disclosures,
  vouch,
  delivery,
  intentions,
  pendingRetries,
  recordAccess,
  config,
  ids,
  clock,
  logger,
  tracer: appTracer,
}) => {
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
    vouch,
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
    vouch,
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
  return { processes, policies, policyExecutor, following };
};
