import type { ForgetLedger } from "../../adapter/storage/forget-ledger.ts";
import type { RuntimeRole } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { CommandRejection } from "../../contracts/command.ts";
import type { Logger } from "../../contracts/logger.ts";
import { dispatchUnderCurrentNames } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { BoundaApp } from "../app.ts";
import type { Dispatcher } from "../dispatch/dispatcher.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { ForgottenRunner } from "../forgotten-app.ts";
import type { CommittedCopies } from "../personal-data/committed-copies.ts";
import type { FormerLedgers } from "../personal-data/former-ledgers.ts";
import type { KeyHierarchy } from "../personal-data/key-hierarchy.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { CreatedPorts } from "../ports/ports.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import type { ReadModelDatabases } from "../read-model/read-model-databases.ts";
import { pendingRebuilds } from "../read-model/rebuild.ts";
import type { StrandedReadModels } from "../read-model/stranded-read-models.ts";
import type { ScheduledCommandWorker } from "../scheduler/worker.ts";
import type { PendingRetries } from "../shared/pending-retries.ts";
import type { RestoreWatch } from "../shared/restores.ts";
import type { FenceWatch } from "../tenant-fences.ts";
import type { DueTimes } from "./due.ts";
import type { ForgettingRecord } from "./forgetting-record.ts";
import type { ForgettingSettlement } from "./forgetting-settlement.ts";
import type { Lag } from "./lag.ts";

export interface CreateLifecycleArgs {
  readonly role: RuntimeRole;
  readonly tenant: string;
  readonly dispatcher: Dispatcher;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
  readonly worker: ScheduledCommandWorker;
  // Starts the watch for a restore of an instance that runs no worker; resolves to what stops it.
  readonly watchForRestores: () => () => void;
  readonly lag: Pick<Lag, "unobserve">;
  readonly fences: Pick<FenceWatch, "frozen">;
  readonly due: DueTimes;
  readonly pendingRetries: PendingRetries;
  // One list per `runUntilIdle` under way.
  readonly observers: Set<CommandRejection[]>;
  readonly tenantForgetting: ForgettingSettlement;
  readonly forgettingRecord: Pick<ForgettingRecord, "takeOver">;
  readonly wrapping: Pick<PersonalKeyWrapping, "close">;
  readonly copies: CommittedCopies | null;
  readonly restores: Pick<RestoreWatch, "flush">;
  readonly readModelDatabases: Pick<ReadModelDatabases, "flush">;
  readonly stranded: Pick<StrandedReadModels, "keep">;
  readonly readModels: ReadModelsRuntime;
  readonly storage: Pick<AppStorage, "close">;
  readonly hierarchy: KeyHierarchy | null;
  readonly ledger: Pick<ForgetLedger, "close"> | null;
  readonly formerLedgers: FormerLedgers | null;
  readonly ports: Pick<CreatedPorts, "dispose">;
  readonly clock: Clock;
  readonly logger: Logger;
}

// The app as it runs: started, stopped, and serving nothing but the notices to its recipients once
// this instance knows its tenant forgotten.
export interface Lifecycle {
  readonly running: Pick<
    BoundaApp,
    "start" | "stop" | "runUntilIdle" | "nextDueAt" | "catchUpReadModels"
  >;
  readonly pendingRebuilds: BoundaApp["pendingRebuilds"];
  // `settled` when the caller settled the forgetting itself.
  enterForgotten(
    keys: KeyHierarchy,
    options?: { readonly settled?: boolean },
  ): Promise<ForgottenRunner>;
  entering(): Promise<ForgottenRunner> | null;
  forgottenRunner(): ForgottenRunner | null;
}

export interface CreateLifecycleFunction {
  (args: CreateLifecycleArgs): Lifecycle;
}

export const createLifecycle: CreateLifecycleFunction = ({
  role,
  tenant: tenantId,
  dispatcher,
  aggregates,
  worker,
  watchForRestores,
  lag: { unobserve: unobserveLag },
  fences,
  due: { nextDueAt, scheduledDueAt, nextRetryAt },
  pendingRetries,
  observers,
  tenantForgetting: { settle: settleForgotten, runnerOf: forgottenRunnerOf },
  forgettingRecord: { takeOver: takeOverForgettingRecord },
  wrapping,
  copies,
  restores,
  readModelDatabases,
  stranded,
  readModels,
  storage,
  hierarchy,
  ledger,
  formerLedgers,
  ports,
  clock,
  logger,
}) => {
  let stopping: Promise<void> | undefined;
  let unwatch: (() => void) | undefined;
  // What this instance runs once it knows the tenant is forgotten, built once.
  let forgottenRunner: ForgottenRunner | null = null;
  let entering: Promise<ForgottenRunner> | null = null;
  let started = false;
  // A failure is logged and forgotten, so the next call that finds the tenant forgotten tries
  // again; `settled` when the caller settled the forgetting itself.
  const enterForgotten = (
    keys: NonNullable<typeof hierarchy>,
    { settled = false } = {},
  ): Promise<ForgottenRunner> => {
    if (entering !== null) return entering;
    const entered: Promise<ForgottenRunner> = (async () => {
      unwatch?.();
      unwatch = undefined;
      await Promise.all([dispatcher.stop(), worker.stop()]);
      if (!settled) {
        const forgetting = keys.tenantKeys.forgotten() ?? (await keys.tenantKeys.refresh());
        if (forgetting !== null) await settleForgotten(forgetting);
      }
      wrapping.close();
      const runner = forgottenRunnerOf(keys, await takeOverForgettingRecord(keys, clock.now()));
      forgottenRunner = runner;
      if (started && stopping === undefined) runner.start();
      return runner;
    })().catch((error: unknown) => {
      if (entering === entered) entering = null;
      logger.error("the tenant's forgetting could not be settled", { tenant: tenantId, error });
      throw error;
    });
    entering = entered;
    return entered;
  };
  return {
    running: {
      start: () => {
        if (stopping !== undefined) return;
        started = true;
        if (entering !== null) {
          entering.then((runner) => runner.start()).catch(() => undefined);
          return;
        }
        if (role === "web") {
          unwatch ??= watchForRestores();
          return;
        }
        dispatcher.start();
        worker.start();
      },
      stop: () => {
        stopping ??= (async () => {
          try {
            unobserveLag();
            unwatch?.();
            // Stopped at once, before anything awaited: their timers go with the call.
            const background = Promise.all([dispatcher.stop(), worker.stop()]);
            const runner = await entering?.catch(() => null);
            await Promise.all([background, runner?.stop()]);
            await copies?.retry();
            await restores.flush();
            await readModelDatabases.flush();
            try {
              await readModels.close();
            } finally {
              try {
                await storage.close();
              } finally {
                await hierarchy?.close();
                try {
                  await ledger?.close?.();
                } finally {
                  await formerLedgers?.close();
                }
              }
            }
          } finally {
            await ports.dispose();
          }
        })();
        return stopping;
      },
      runUntilIdle: async ({ maxPasses = Number.POSITIVE_INFINITY } = {}) => {
        if (entering !== null) {
          return { idle: await (await entering).runUntilIdle(maxPasses), rejections: [] };
        }
        const rejections: CommandRejection[] = [];
        observers.add(rejections);
        try {
          for (let round = 0; round < maxPasses; round += 1) {
            pendingRetries.startRound();
            const advanced = await dispatcher.processOnce();
            const ran = await worker.runOnce();
            if (advanced || ran > 0) continue;
            if (!(await pendingRetries.skipToNext(scheduledDueAt, nextRetryAt))) {
              return { idle: true, rejections };
            }
          }
          return { idle: false, rejections };
        } finally {
          observers.delete(rejections);
        }
      },
      // Nothing is due while the tenant is frozen: lifting the freeze is what wakes a host again.
      nextDueAt: async () => {
        if (entering !== null) return (await entering).nextDueAt();
        return fences.frozen() ? null : nextDueAt();
      },
      catchUpReadModels: async ({ through } = {}) => {
        if (entering !== null) return;
        if (through === undefined) return dispatcher.catchUp("projection");
        if (through.scheduled) return;
        // No pass runs before this one, and an instance never started runs no other.
        if (!fences.frozen()) await stranded.keep(clock.now());
        await dispatcher.catchUpThrough(dispatchUnderCurrentNames(aggregates, through));
      },
    },
    pendingRebuilds: async () => {
      if (entering !== null) return [];
      const paused = await Promise.all(
        Object.values(readModels.byName).map(async ({ name, storage }) =>
          (await pendingRebuilds(storage.checkpointStore)).includes(name) ? [name] : [],
        ),
      );
      return paused.flat();
    },
    enterForgotten,
    entering: () => entering,
    forgottenRunner: () => forgottenRunner,
  };
};
