import type { Adapter } from "../adapter/adapter.ts";
import { resolveConfig } from "../config/schema.ts";
import type { Config, ResolvedConfig } from "../config/types.ts";
import { createFixedClock, type FixedClock } from "../contracts/clock.ts";
import { createSequentialIdGenerator, type IdGenerator } from "../contracts/ids.ts";
import { type Logger, silentLogger } from "../contracts/logger.ts";
import { memory } from "../memory/index.ts";
import type { Registry } from "../modules/registry.ts";
import { buildAggregates } from "./aggregate/build-aggregates.ts";
import { createAggregateLoader } from "./aggregate/load-aggregate.ts";
import type { AggregatesRuntime } from "./aggregate/runtime.ts";
import { createCommandPipeline } from "./command/pipeline.ts";
import { createStoredCommands } from "./command/stored-commands.ts";
import { createRestrictedRetries } from "./dead-letters/restricted.ts";
import { createDeadLetterRetry, type DeadLetterRetry } from "./dead-letters/retry.ts";
import { createDispatcher, type Dispatcher } from "./dispatch/dispatcher.ts";
import type { AppStorage } from "./events/app-event-store.ts";
import { lawsOf } from "./laws/declared.ts";
import { createAccessLog } from "./personal-data/access.ts";
import { openDatabaseKey } from "./personal-data/blind-index.ts";
import { buildPersonalCategories } from "./personal-data/categories.ts";
import { createForgetIntentions } from "./personal-data/intention.ts";
import type { ForgetLedgerReconciliation } from "./personal-data/reconciliation.ts";
import { marksFingerprint } from "./personal-data/resealing.ts";
import {
  createRestrictedPersonsSubscriber,
  restrictedPersonsHosts,
} from "./personal-data/restricted-persons.ts";
import { DEFAULT_TENANT } from "./personal-data/tenant-keys.ts";
import { buildPolicies, type PoliciesRuntime } from "./policy/build-policies.ts";
import { createDelayedPolicies } from "./policy/delayed.ts";
import { createPolicyExecutor, type PolicyExecutor } from "./policy/executor.ts";
import { createPolicySubscriber, POLICIES_SUBSCRIBER } from "./policy/runner.ts";
import { createPorts } from "./ports/ports.ts";
import { buildProcesses } from "./process/build-processes.ts";
import { createProcessRunner, PROCESSES_SUBSCRIBER, type ProcessRunner } from "./process/runner.ts";
import { createProjectionSubscriber } from "./projection/runner.ts";
import {
  adapterForReadModel,
  buildReadModels,
  type ReadModelsRuntime,
} from "./read-model/build-read-models.ts";
import { openReadModelSealing } from "./read-model/sealing.ts";
import { streamSeals } from "./read-model/settled-scrubs.ts";
import { buildRecipients, currentAddress, NO_RECIPIENTS } from "./recipients/build.ts";
import { createRecipientNotices } from "./recipients/notices.ts";
import {
  type CreateScheduledCommandWorkerArgs,
  createScheduledCommandWorker,
  type RedactionScrubs,
  type ScheduledCommandWorker,
} from "./scheduler/worker.ts";
import { ignoredRetries } from "./shared/pending-retries.ts";
import type { RestoreWatch } from "./shared/restores.ts";
import { tracer } from "./telemetry.ts";
import { defaultPorts, testWrapping, withPersonalKeys } from "./test-support.ts";

export interface ReactiveHarness {
  readonly storage: AppStorage;
  readonly config: ResolvedConfig;
  readonly aggregates: AggregatesRuntime;
  readonly readModels: ReadModelsRuntime;
  readonly pipeline: ReturnType<typeof createCommandPipeline>;
  readonly policies: PoliciesRuntime;
  readonly policyExecutor: PolicyExecutor;
  readonly ids: IdGenerator;
  readonly logger: Logger;
  readonly clock: FixedClock;
  /**
   * Creates another dispatcher over the same storage, to simulate a second instance.
   */
  createDispatcher(): Dispatcher;
  readonly dispatcher: Dispatcher;
  readonly processes: ProcessRunner;
  readonly retries: DeadLetterRetry;
  readonly worker: ScheduledCommandWorker;
}

export interface CreateReactiveHarnessArgs {
  readonly registry: Registry;
  readonly config?: Partial<Omit<Config, "storage">>;
  readonly logger?: Logger;
  /**
   * The storage to run on; the in-memory adapter unless given.
   */
  readonly adapter?: Adapter;
  readonly restores?: RestoreWatch;
  readonly reconciliation?: ForgetLedgerReconciliation;
  readonly restoring?: CreateScheduledCommandWorkerArgs["restoring"];
  readonly redactionScrubs?: RedactionScrubs;
  readonly paused?: () => boolean;
}

export interface CreateReactiveHarnessFunction {
  (args: CreateReactiveHarnessArgs): Promise<ReactiveHarness>;
}

/**
 * Wires the write side, projections, policies, processes and the scheduled-command worker of a
 * registry on the in-memory adapter with deterministic ids and clock. For kernel tests.
 */
export const createReactiveHarness: CreateReactiveHarnessFunction = async ({
  registry,
  config: overrides = {},
  logger = silentLogger,
  adapter = memory(),
  restores,
  reconciliation,
  restoring,
  redactionScrubs,
  paused,
}) => {
  const clock = createFixedClock();
  const storage = withPersonalKeys(await adapter.createStorage(), clock);
  const config = resolveConfig(
    {
      storage: adapter,
      ports: defaultPorts(registry),
      ...overrides,
    },
    lawsOf(registry.personalData),
    null,
  );
  const ids = createSequentialIdGenerator();
  const ports = await createPorts({
    registry,
    config: config.ports,
    env: {},
    tenant: DEFAULT_TENANT,
    logger,
    clock,
  });
  const aggregates = buildAggregates({ registry, ports: ports.byAggregate, config });
  const loader = createAggregateLoader({
    snapshotStore: storage.snapshotStore,
    storedMarks: aggregates.storedMarks,
    logger,
    strict: true,
  });
  const readModels = await buildReadModels({ registry, config, logger });
  const personalCategories = buildPersonalCategories({
    module: registry.personalData,
    retention: config.runtime.personalData.retention,
    laws: config.runtime.personalData.laws,
  });
  const sealing = await openReadModelSealing({
    layouts: Object.values(readModels.byName).map(({ layout }) => layout),
    keys: storage.personalKeys,
    eventStore: storage.eventStore,
    acceptedDeclaration: storage.acceptedDeclaration,
    categories: personalCategories,
    databaseKey: await openDatabaseKey({
      store: storage.indexKeys,
      wrapping: testWrapping(clock),
      clock,
    }),
    scheduler: storage.scheduler,
  });
  const recordAccess = createAccessLog({
    hook: undefined,
    env: {},
    tenant: DEFAULT_TENANT,
    logger,
    clock,
  });
  const processDefinitions = buildProcesses({ registry, aggregates, config });
  const pipeline = createCommandPipeline({
    tracer: tracer,
    aggregates,
    loader,
    storage,
    config,
    ids,
    clock,
    logger,
    recordAccess,
    marks: marksFingerprint({ aggregates, processes: processDefinitions }),
  });
  const policies = buildPolicies({ registry, aggregates });
  const recipients = buildRecipients({ registry, categories: personalCategories, ports });
  const intentions = createForgetIntentions({
    ledger: null,
    categories: storage.personalKeys,
    ids,
    clock,
    logger,
  });
  const policyExecutor = createPolicyExecutor({
    tracer: tracer,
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
  });
  const processes = createProcessRunner({
    tracer: tracer,
    processes: processDefinitions,
    aggregates,
    pipeline,
    storage,
    config,
    personalCategories,
    recipients,
    ids,
    clock,
    pendingRetries: ignoredRetries,
    logger,
    intentions,
    recordAccess,
  });
  // No start read the store: a name it records later than this is one newer code scheduled.
  const storedCommands = createStoredCommands({
    aggregates,
    eventStore: storage.eventStore,
    started: [],
  });
  const retries = createDeadLetterRetry({
    storage,
    aggregates,
    pipeline,
    storedCommands,
    policies,
    policyExecutor,
    processes,
    notices: createRecipientNotices({
      tracer: tracer,
      recipients: NO_RECIPIENTS,
      aggregates,
      storage,
      config,
      clock,
      recordAccess,
    }),
    config,
    ids,
    clock,
  });
  const worker = createScheduledCommandWorker({
    tracer: tracer,
    storage,
    aggregates,
    storedCommands,
    pipeline,
    processes,
    delayedPolicies: createDelayedPolicies({
      policies,
      aggregates,
      executor: policyExecutor,
      eventStore: storage.eventStore,
      config,
      logger,
    }),
    restrictedRetries: createRestrictedRetries({ storage, retries, clock, logger }),
    restores,
    reconciliation,
    restoring,
    redactionScrubs,
    ...(paused === undefined ? {} : { paused }),
    intentions,
    categories: personalCategories,
    addressOf: currentAddress(recipients),
    recordAccess,
    reactive: [POLICIES_SUBSCRIBER, PROCESSES_SUBSCRIBER],
    standing: (subscriber) => dispatcher.positionOf(subscriber),
    config,
    ids,
    clock,
    logger,
  });
  const makeDispatcher = (): Dispatcher =>
    createDispatcher({
      tracer: tracer,
      eventStore: storage.eventStore,
      checkpointStore: storage.checkpointStore,
      subscribers: [
        ...Object.values(readModels.byName).map((readModel) =>
          createProjectionSubscriber({
            aggregates,
            tracer: tracer,
            readModel,
            sealing,
            logger,
            errorText: config.runtime.telemetry.errorText,
            budget: { clock, maxMs: config.runtime.dispatcher.projectionBatchTimeMs },
            // The harness does not watch a read model's database for a restore.
            reached: null,
            stream: storage.eventStore,
            sealed: () => streamSeals(storage.checkpointStore),
          }),
        ),
        ...restrictedPersonsHosts({
          readModels: Object.values(readModels.byName),
          adapterOf: (name) => adapterForReadModel({ name, config }),
        }).map((readModel) =>
          createRestrictedPersonsSubscriber({
            tracer: tracer,
            readModel,
            logger,
            errorText: config.runtime.telemetry.errorText,
          }),
        ),
        createPolicySubscriber({
          policies,
          aggregates,
          executor: policyExecutor,
          storage,
          config,
          clock,
          pendingRetries: ignoredRetries,
          logger,
        }),
        processes,
      ],
      batchSize: config.runtime.dispatcher.batchSize,
      pollIntervalMs: config.runtime.dispatcher.pollIntervalMs,
      backoff: config.runtime.dispatcher.backoff,
      clock,
      logger,
      errorText: config.runtime.telemetry.errorText,
    });
  const dispatcher = makeDispatcher();
  return {
    storage,
    config,
    aggregates,
    readModels,
    pipeline,
    policies,
    policyExecutor,
    ids,
    logger,
    clock,
    createDispatcher: makeDispatcher,
    dispatcher,
    processes,
    retries,
    worker,
  };
};
