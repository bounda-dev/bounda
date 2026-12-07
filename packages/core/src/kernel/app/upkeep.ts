import type { Checkpoint } from "../../adapter/storage/checkpoint-store.ts";
import type { DeadLetterKind } from "../../adapter/storage/dead-letter-store.ts";
import { DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS } from "../../config/defaults.ts";
import type { ErrorText, ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { RebuildReadModelOptions } from "../app.ts";
import { createDeadLetterRetention, type DeadLetterRetention } from "../dead-letters/retention.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import {
  type CreatePersonalDataBackfillArgs,
  createPersonalDataBackfill,
  othersRunningIn,
  type PersonalDataBackfill,
} from "../personal-data/backfill.ts";
import type { DatabaseKey } from "../personal-data/blind-index.ts";
import type { PersonalCategories } from "../personal-data/categories.ts";
import type { FormerLedgers } from "../personal-data/former-ledgers.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import { pruneAsApplied } from "../personal-data/ledger-prune.ts";
import { marksPersonalFields } from "../personal-data/marks.ts";
import {
  createForgetLedgerReconciliation,
  type ForgetLedgerReconciliation,
  type RetentionDueFunction,
} from "../personal-data/reconciliation.ts";
import type { Redactions } from "../personal-data/redact.ts";
import { createPersonalDataReseal, type PersonalDataReseal } from "../personal-data/reseal.ts";
import {
  appRetentionDue,
  createRetentionSweep,
  type RetentionSweep,
  retains,
} from "../personal-data/retention.ts";
import { createKeyRotation, type KeyRotation } from "../personal-data/rotation.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { PoliciesRuntime } from "../policy/build-policies.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import { REDACTION_REBUILD_BATCHES, type RebuildReadModelResult } from "../read-model/rebuild.ts";
import { createResealReadModels } from "../read-model/reseal-read-models.ts";
import { currentPort, type RecipientsRuntime } from "../recipients/build.ts";
import type { TracerFunction } from "../telemetry.ts";
import type { LedgerInForce } from "./forget-ledgers.ts";

export interface CreateUpkeepArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly policies: PoliciesRuntime;
  readonly readModels: ReadModelsRuntime;
  readonly storage: AppStorage;
  readonly written: GuardedStorage;
  readonly categories: PersonalCategories;
  readonly recipients: RecipientsRuntime;
  readonly intentions: ForgetIntentions;
  readonly wrapping: PersonalKeyWrapping;
  readonly hierarchy: KeyHierarchy | null;
  readonly databaseKey: DatabaseKey | null;
  readonly forgetLedger: LedgerInForce | null;
  readonly formerLedgers: FormerLedgers | null;
  readonly keepForMs: number | null;
  readonly tenantForgotten: () => boolean;
  readonly rebuild: (
    name: string,
    options?: RebuildReadModelOptions,
  ) => Promise<RebuildReadModelResult>;
  // The fingerprint of what the backfill walks, its lease, and that of what the answers mark:
  // `null` each when the code marks nothing.
  readonly walked: string | null;
  readonly backfillLease: CreatePersonalDataBackfillArgs["lease"] | null;
  readonly marks: string | null;
  readonly onRedacted: Redactions["onRedacted"];
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

// What the worker keeps up in the background beside the registry's own work.
export interface Upkeep {
  readonly retention: RetentionSweep | undefined;
  readonly letterRetention: DeadLetterRetention;
  readonly redactions: Redactions;
  readonly retentionDue: RetentionDueFunction;
  readonly reconciliation: ForgetLedgerReconciliation | undefined;
  readonly reseal: PersonalDataReseal | undefined;
  readonly rotation: KeyRotation | undefined;
  readonly backfill: PersonalDataBackfill | undefined;
  // Whether a category's retention counts from each person's last activity.
  readonly recordsActivity: boolean;
  // Whether code of other marks runs now, as in a rolling deploy, as the backfill's walk tells it.
  readonly othersRunning: () => Promise<boolean>;
}

export interface CreateUpkeepFunction {
  (args: CreateUpkeepArgs): Upkeep;
}

export const createUpkeep: CreateUpkeepFunction = ({
  aggregates,
  processes: processDefinitions,
  policies,
  readModels,
  storage,
  written,
  categories: personalCategories,
  recipients,
  intentions,
  wrapping,
  hierarchy,
  databaseKey,
  forgetLedger,
  formerLedgers,
  keepForMs,
  tenantForgotten,
  rebuild,
  walked,
  backfillLease,
  marks,
  onRedacted,
  recordAccess,
  config,
  ids,
  clock,
  logger,
  errorText,
  tracer: appTracer,
}) => {
  const { concurrencyRetries } = config.runtime.commands;
  // Without a retention the sweep still ends what a forgetting kept that no erasure exemption
  // keeps any more, which only an app that marks personal fields can hold.
  const recordsActivity = retains(personalCategories);
  const retention =
    recordsActivity || marksPersonalFields({ aggregates, processes: processDefinitions })
      ? createRetentionSweep({
          storage: written,
          intentions,
          categories: personalCategories,
          recipients,
          ids,
          clock,
          logger,
          concurrencyRetries: config.runtime.commands.concurrencyRetries,
          batchSize: config.runtime.dispatcher.batchSize,
          forgotten: wrapping.drop,
          recordAccess,
        })
      : undefined;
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
  const othersRunningOf = (checkpoints: readonly Checkpoint[]): boolean =>
    othersRunningIn({ checkpoints, marks: walked, at: clock.now().getTime() });
  const redactions: Redactions = {
    storage: written,
    wrapping,
    intentions,
    aggregates,
    processes: processDefinitions,
    ids,
    clock,
    logger,
    concurrencyRetries,
    portOf: currentPort(recipients),
    ledgered: forgetLedger !== null,
    rewrites: async (checkpoints) => !othersRunningOf(await checkpoints.list()),
    onRedacted,
  };
  const retentionDue = appRetentionDue({
    categories: personalCategories,
    batchSize: config.runtime.dispatcher.batchSize,
    checkpoints: written.checkpointStore,
  });
  // A configuration that names former stores alone reconciles them as one with a ledger in force
  // does, with the defaults of one.
  const reconciling =
    forgetLedger === null && formerLedgers === null
      ? null
      : {
          reconciliation: createForgetLedgerReconciliation({
            ledger: forgetLedger?.store ?? null,
            ...(forgetLedger === null ? {} : { landing: forgetLedger.landing }),
            ...(formerLedgers === null
              ? {}
              : {
                  formers: () => formerLedgers.opened(),
                  // As `bounda forget-ledger prune --all-tenants` prunes a store the configuration
                  // no longer names as its ledger: an entry goes once the database holds what it
                  // records or nothing applies it, whatever the row says, so one landed below
                  // the row stays for `stranded` to list.
                  pruneFormer: (former, now, formerKeepForMs) =>
                    pruneAsApplied({
                      ledger: former,
                      forgotten: async () => tenantForgotten(),
                      withStorage: (work) => work(written),
                      rules: () => ({
                        categories: personalCategories,
                        aggregates,
                        processes: processDefinitions,
                        batchSize: config.runtime.dispatcher.batchSize,
                        portOf: currentPort(recipients),
                      }),
                      keepForMs: formerKeepForMs,
                      now,
                      followed: false,
                    }),
                }),
            intentions,
            retentionDue,
            storage: written,
            ids,
            clock,
            logger,
            concurrencyRetries,
            categories: personalCategories,
            recipients,
            batchSize: config.runtime.dispatcher.batchSize,
            reconcileEveryMs:
              forgetLedger?.config.reconcileEveryMs ?? DEFAULT_FORGET_LEDGER_RECONCILE_EVERY_MS,
            keepForMs,
            forgotten: wrapping.drop,
            redactions,
            recordAccess,
          }),
        };
  const reconciliation = reconciling?.reconciliation;
  const reseal =
    hierarchy === null
      ? undefined
      : createPersonalDataReseal({
          storage: written,
          wrapping,
          tenantKeys: hierarchy.tenantKeys,
          databaseKey,
          readModels: createResealReadModels({
            readModels: Object.values(readModels.byName),
            rebuild: (name, options) => rebuild(name, options),
            maxEvents: config.runtime.dispatcher.batchSize * REDACTION_REBUILD_BATCHES,
          }),
          batchSize: config.runtime.dispatcher.batchSize,
          clock,
          logger,
          recordAccess,
        });
  const rotation =
    hierarchy === null
      ? undefined
      : createKeyRotation({
          keys: written.personalKeys,
          indexKeys: written.indexKeys,
          checkpoints: written.checkpointStore,
          tenantKeys: hierarchy.tenantKeys,
          master: hierarchy.master,
          wrapping,
          reseal,
          clock,
          logger,
        });
  const backfill =
    walked === null || marks === null || backfillLease === null
      ? undefined
      : createPersonalDataBackfill({
          tracer: appTracer,
          storage: written,
          reading: storage.eventStore,
          atRest: storage.atRest,
          aggregates,
          processes: processDefinitions,
          wrapping,
          marks: walked,
          lease: backfillLease,
          answerMarks: marks,
          batchSize: config.runtime.dispatcher.batchSize,
          recordsActivity,
          clock,
          logger,
          errorText,
          ...(reconciliation === undefined
            ? {}
            : {
                settle: (after) => reconciliation.settle(clock.now(), after),
              }),
        });
  return {
    retention,
    letterRetention,
    redactions,
    retentionDue,
    reconciliation,
    reseal,
    rotation,
    backfill,
    recordsActivity,
    othersRunning: async () => othersRunningOf(await written.checkpointStore.list()),
  };
};
