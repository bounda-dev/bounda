import type { TenantForgetting } from "../adapter/storage/tenant-key-store.ts";
import type { ErrorText, ResolvedConfig } from "../config/types.ts";
import type { Clock } from "../contracts/clock.ts";
import {
  DeadLetterNotRetriableError,
  type TenantForgottenError,
  ValidationError,
} from "../contracts/errors.ts";
import type { IdGenerator } from "../contracts/ids.ts";
import type { Logger } from "../contracts/logger.ts";
import { checkActor } from "../contracts/metadata.ts";
import type { ForgetTenantAccess } from "../modules/audit.ts";
import type { CommandsFacade, QueriesFacade, Registry } from "../modules/registry.ts";
import { failureUnderCurrentName, type LetterNames } from "./aggregate/lineage.ts";
import type { AppLag, BoundaApp, BoundaClient } from "./app.ts";
import { createDeadLetters, type DeadLetters } from "./dead-letters/dead-letters.ts";
import { createRecipientLetterRetry } from "./dead-letters/retry.ts";
import { createDispatcher } from "./dispatch/dispatcher.ts";
import type { SubscriberFailures } from "./dispatch/subscriber-failures.ts";
import type { AppStorage } from "./events/app-event-store.ts";
import type { GlobalStream } from "./events/global-stream.ts";
import { type RecordHostRejection, recordedRejections } from "./host-log.ts";
import { type RecordAccess, recordedChange } from "./personal-data/access.ts";
import { createTenantNoticeSubscriber, rejecting } from "./personal-data/forgotten-tenant.ts";
import type { RemovedStaleTenantKeys } from "./personal-data/tenant-key-stores.ts";
import type { TenantKeys } from "./personal-data/tenant-keys.ts";
import type { RecipientDelivery, RecipientNotices } from "./recipients/notices.ts";
import type { PendingRetries } from "./shared/pending-retries.ts";
import type { RestoreWatch } from "./shared/restores.ts";
import { runtimeText } from "./shared/runtime-text.ts";
import { type AppStatus, readAppStatus } from "./status.ts";
import type { TracerFunction } from "./telemetry.ts";

/**
 * What an app whose tenant was forgotten still runs: the notices to the recipients of the tenant's
 * data, through their own claims, retries and dead letters, and what reports on them.
 */
export interface ForgottenRunner {
  start(): void;
  stop(): Promise<void>;
  runUntilIdle(maxPasses: number): Promise<boolean>;
  nextDueAt(): Promise<Date | null>;
  getLag(): Promise<AppLag>;
  status(): Promise<AppStatus>;
  deadLetters(actor: string | undefined): DeadLetters;
  /**
   * The forgetting's record was taken here, by the call that made it: nothing is left to record.
   */
  forgettingRecorded(): void;
}

export interface CreateForgottenRunnerArgs {
  readonly storage: AppStorage;
  // Whose lineages name a letter's handler, aggregate, event and command, kept under their
  // identities and the command's name it was filed with, as they read now.
  readonly names: LetterNames;
  readonly config: ResolvedConfig;
  readonly notices: RecipientNotices;
  readonly delivery: RecipientDelivery;
  readonly recordAccess: RecordAccess;
  readonly restores: RestoreWatch;
  readonly tenantKeys: Pick<TenantKeys, "status">;
  readonly forgotten: () => TenantForgottenError;
  /**
   * Settles the forgetting again in a database restored under the app.
   */
  readonly resettle: () => Promise<void>;
  // Whether a database of the tenant shows its fence below forgotten, as a copy restored by hand
  // leaves it.
  readonly lowered: () => Promise<boolean>;
  /**
   * Runs once every recipient was told of the forgetting, its notices delivered or their dead
   * letters resolved: what the database and the forget ledger still held for them can go. Resolves
   * `null` once all of it went, or to when to run again; runs again after a restore found.
   */
  readonly discharge: () => Promise<Date | null>;
  /**
   * Runs before each pass until the discharge went through.
   */
  readonly retain: (now: Date) => Promise<void>;
  /**
   * Records the forgetting when the call that made it recorded nothing, as one whose process died
   * does, once no one else holds it: resolves `null` once nothing is left to record, or to when to
   * try again. Never rejects.
   */
  readonly recordForgetting: (now: Date) => Promise<Date | null>;
  // When it is due first, as the start found it; `null` with nothing left to record.
  readonly recordAt: Date | null;
  /**
   * Whether the forget ledger holds nothing of the tenant, `null` without one.
   */
  readonly ledgerCleared: () => Promise<boolean | null>;
  /**
   * Whether the tenant key store's record holds no key of the tenant's database files.
   */
  readonly fileKeysDestroyed: () => Promise<boolean>;
  readonly pendingRetries: PendingRetries;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly errorText: ErrorText;
  readonly tracer: TracerFunction;
}

export interface CreateForgottenRunnerFunction {
  (args: CreateForgottenRunnerArgs): ForgottenRunner;
}

export const createForgottenRunner: CreateForgottenRunnerFunction = ({
  storage,
  names,
  config,
  notices,
  delivery,
  recordAccess,
  restores,
  tenantKeys,
  forgotten,
  resettle,
  lowered,
  discharge,
  retain,
  recordForgetting,
  recordAt: firstRecordAt,
  ledgerCleared,
  fileKeysDestroyed,
  pendingRetries,
  ids,
  clock,
  logger,
  errorText,
  tracer,
}) => {
  // When the forgetting's record is next tried, `null` once nothing is left to record.
  let recordAt: number | null = firstRecordAt?.getTime() ?? null;
  const recordDue = async (): Promise<void> => {
    const now = clock.now();
    if (recordAt === null || now.getTime() < recordAt) return;
    recordAt = (await recordForgetting(now))?.getTime() ?? null;
  };
  let discharged = false;
  // When the discharge that did not go through all the way is due again.
  let dischargeAt: Date | null = null;
  // Every notice of the forgetting delivered, or its letter retried or discarded.
  const told = async (): Promise<boolean> =>
    (await dispatcher.getLag()).maxLag === 0 &&
    (await storage.deadLetterStore.count({ kind: "recipient", status: "failed" })) === 0;
  const dischargeOnceTold = async (): Promise<void> => {
    if (discharged) return;
    if (dischargeAt !== null && clock.now() < dischargeAt) return;
    if (!(await told())) return;
    // Every notice of the forgetting delivered or settled: its letters serve nobody any longer.
    await storage.deadLetterStore.clear();
    dischargeAt = await discharge();
    discharged = dischargeAt === null;
  };
  const dispatcher = createDispatcher({
    eventStore: storage.eventStore,
    checkpointStore: storage.checkpointStore,
    subscribers: [createTenantNoticeSubscriber({ delivery })],
    batchSize: config.runtime.dispatcher.batchSize,
    pollIntervalMs: config.runtime.dispatcher.pollIntervalMs,
    backoff: config.runtime.dispatcher.backoff,
    catchUp: config.runtime.dispatcher.catchUp,
    idleIntervalMs: config.runtime.dispatcher.idleIntervalMs,
    ...(storage.notifier === undefined ? {} : { notifier: storage.notifier }),
    // A copy restored under the app lacks what the forgetting removed: it is settled again first.
    beforePass: async () => {
      const restored = (await restores.check(clock.now())) !== null;
      if (restored || (await lowered())) {
        if (!restored) {
          logger.warn(
            "a database of the forgotten tenant showed its fence lowered, as a copy restored by hand leaves it: settled again",
          );
        }
        await resettle();
        // The copy brought back what the discharge removed from the database.
        discharged = false;
        dischargeAt = null;
      }
      await recordDue();
      if (!discharged) await retain(clock.now());
      await dischargeOnceTold();
    },
    clock,
    logger,
    errorText,
    tracer,
  });
  const retries = createRecipientLetterRetry({
    storage,
    aggregates: names.aggregates,
    notices,
    config,
    ids,
    clock,
  });
  const getLag = async (): Promise<AppLag> => ({
    ...(await dispatcher.standings()),
    waitingDeadlines: 0,
    forgetLedger: null,
    personalDataBackfill: null,
    frozen: false,
  });
  return {
    start: () => {
      if (config.runtime.role !== "web") dispatcher.start();
    },
    stop: () => dispatcher.stop(),
    runUntilIdle: async (maxPasses) => {
      for (let round = 0; round < maxPasses; round += 1) {
        pendingRetries.startRound();
        if (await dispatcher.processOnce()) continue;
        if (
          !(await pendingRetries.skipToNext(
            async () => null,
            async () => null,
          ))
        ) {
          await dischargeOnceTold();
          return true;
        }
      }
      return false;
    },
    forgettingRecorded: () => {
      recordAt = null;
    },
    nextDueAt: async () => {
      const due = discharged ? null : dischargeAt;
      if (recordAt === null) return due;
      return due === null || recordAt < due.getTime() ? new Date(recordAt) : due;
    },
    getLag,
    status: () =>
      readAppStatus({
        config,
        logger,
        lag: async () => ({
          ...(await dispatcher.standings()),
          waitingDeadlines: 0,
          forgetLedger: null,
        }),
        failures: storage.subscriberFailures,
        failureUnderCurrentName: failureUnderCurrentName({
          eventStore: storage.eventStore,
          aggregates: names.aggregates,
        }),
        restores,
        tenant: () => tenantKeys.status(),
        forgottenTenant: async () => ({
          recipientsTold: await told(),
          forgetLedgerCleared: await ledgerCleared(),
          fileKeysDestroyed: await fileKeysDestroyed(),
        }),
      }),
    deadLetters: (actor) =>
      createDeadLetters({
        storage,
        names,
        retries,
        processes: {
          parkedBehind: async () => 0,
          stillParked: async () => 0,
          abandon: async ({ letter }) => {
            throw new DeadLetterNotRetriableError(
              `Dead letter "${letter.id}" is a process's, and the tenant was forgotten: ${forgotten().message}`,
            );
          },
        },
        clock,
        logger,
        errorText,
        tracer,
        actor,
        recordAccess,
      }),
  };
};

export interface ForgottenAppArgs {
  readonly config: ResolvedConfig;
  readonly role: ResolvedConfig["runtime"]["role"];
  readonly runner: ForgottenRunner;
  readonly forgotten: () => TenantForgottenError;
  readonly forgetting: TenantForgetting;
  readonly tenant: string;
  // The copies of the tenant's key its forgetting left, each recorded.
  readonly removeKeyCopies: BoundaApp["removeKeyCopies"];
  // The same, as `forgetTenant` tries them again, counted in its own record.
  readonly copiesOfForgetting: () => Promise<RemovedStaleTenantKeys>;
  readonly recordAccess: RecordAccess;
  readonly recordRejection: RecordHostRejection;
  /**
   * Closes everything the start opened.
   */
  readonly close: () => Promise<void>;
}

/**
 * An app started for a tenant forgotten already: every call rejects with `TenantForgottenError`
 * but the lag, the status, the dead letters, and `forgetTenant`, which resolves to the forgetting
 * as it was; its background work tells the recipients of the tenant's data.
 */
export const forgottenApp = <R extends Registry>({
  config,
  role,
  runner,
  forgotten,
  forgetting,
  tenant,
  removeKeyCopies,
  copiesOfForgetting,
  recordAccess,
  recordRejection,
  close,
}: ForgottenAppArgs): BoundaApp<R> => {
  const reject = async (): Promise<never> => {
    throw forgotten();
  };
  const clientOf = (
    actor: string | undefined,
  ): BoundaClient<R> & {
    readonly deadLetters: DeadLetters;
  } =>
    recordedRejections({
      client: {
        commands: rejecting(forgotten) as CommandsFacade<R>,
        queries: rejecting(forgotten) as QueriesFacade<R>,
        getLag: () => runner.getLag(),
        status: () => runner.status(),
        subscriberFailures: rejecting(forgotten) as SubscriberFailures,
        events: rejecting(forgotten) as GlobalStream,
        deadLetters: runner.deadLetters(actor),
        rebuildReadModel: reject,
        forget: reject,
        exportPersonalData: reject,
        streamPersonalData: reject,
        recipientsOf: reject,
        getLaws: reject,
        restrict: reject,
        unrestrict: reject,
        redact: reject,
        // Recorded as the live app records it: the forgetting as it was, with the copies it left.
        forgetTenant: (name) =>
          recordedChange(
            (outcome, error, detail: ForgetTenantAccess["detail"]) =>
              recordAccess({
                operation: "forgetTenant",
                detail,
                actor,
                persons: [],
                personCount: 0,
                outcome,
                error,
              }),
            async (report) => {
              if (name !== tenant) {
                throw runtimeText(
                  new ValidationError(
                    `forgetTenant names tenant ${name}, and the app serves another`,
                    [{ path: ["tenant"], message: "Expected the tenant the app serves" }],
                  ),
                );
              }
              report.changing();
              const keyCopies = await copiesOfForgetting();
              report.changed({
                eventId: forgetting.eventId,
                takenOver: false,
                keyCopies: {
                  removed: keyCopies.removed.length,
                  refused: keyCopies.refused.length,
                  unreached: keyCopies.unreached.length,
                },
              });
              return {
                tenant,
                forgottenAt: forgetting.at,
                eventId: forgetting.eventId,
                keyCopies,
              };
            },
          ),
        exportTenant: reject,
        freezeTenant: reject,
        unfreezeTenant: reject,
        rotateTenantKey: reject,
        retireTenantKeys: reject,
        personalDataChanges: reject,
        previewPersonalDataChanges: reject,
        acceptPersonalDataChanges: reject,
        as: (next) => {
          checkActor(next);
          return clientOf(next);
        },
      },
      record: recordRejection,
      tenant,
      actor,
    });
  let stopping: Promise<void> | undefined;
  return {
    ...clientOf(undefined),
    config,
    role,
    tenant,
    start: () => {
      if (stopping === undefined) runner.start();
    },
    stop: () => {
      stopping ??= (async () => {
        try {
          await runner.stop();
        } finally {
          await close();
        }
      })();
      return stopping;
    },
    runUntilIdle: async ({ maxPasses = Number.POSITIVE_INFINITY } = {}) => ({
      idle: await runner.runUntilIdle(maxPasses),
      rejections: [],
    }),
    nextDueAt: () => runner.nextDueAt(),
    catchUpReadModels: async () => undefined,
    rebuildReadModel: reject,
    pendingRebuilds: async () => [],
    forgetAgain: reject,
    applyAgain: reject,
    restored: reject,
    captureStoredSamples: reject,
    captureReproduction: reject,
    removeKeyCopies,
  };
};
