import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import { RebuildSupersededError } from "../../contracts/errors.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { RebuildReadModelOptions } from "../app.ts";
import type { GuardedStorage } from "../events/guarded-storage.ts";
import { othersRunningIn } from "../personal-data/backfill.ts";
import type { ForgetIntentions } from "../personal-data/intention.ts";
import { type Redactions, settleRedaction } from "../personal-data/redact.ts";
import {
  type RedactionScrubPayload,
  type ScrubWaitsArgs,
  scrubWaits,
} from "../personal-data/redaction.ts";
import type { PersonalKeyWrapping } from "../personal-data/wrapped-keys.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { projectionSubscriberName } from "../projection/runner.ts";
import type { ReadModelRuntime } from "../read-model/build-read-models.ts";
import {
  REDACTION_REBUILD_BATCHES,
  type RebuildReadModelResult,
  rebuildsPassed,
  rebuiltMark,
} from "../read-model/rebuild.ts";
import type { Serving } from "../read-model/serving.ts";
import { markUnredacted, recordSettled, type SettledScrubs } from "../read-model/settled-scrubs.ts";
import { currentPort, type RecipientsRuntime } from "../recipients/build.ts";
import type { RedactionScrubs } from "../scheduler/worker.ts";
import type { LedgerInForce } from "./forget-ledgers.ts";

export interface CreateRedactionsArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  // Those a scrub passes, as `scrubbedReadModels` lists them.
  readonly readModels: readonly ReadModelRuntime[];
  // The checkpoints of every database this code's read models live in, the stream's among them.
  readonly stores: readonly CheckpointStore[];
  readonly serving: Serving;
  readonly settledScrubs: Pick<SettledScrubs, "step">;
  readonly written: GuardedStorage;
  readonly recipients: RecipientsRuntime;
  readonly intentions: ForgetIntentions;
  readonly wrapping: PersonalKeyWrapping;
  readonly forgetLedger: LedgerInForce | null;
  // The fingerprint of what the backfill walks, `null` when the code marks nothing.
  readonly walked: string | null;
  readonly heldAtStart: ScrubWaitsArgs["heldAtStart"];
  readonly rebuild: (
    name: string,
    options?: RebuildReadModelOptions,
  ) => Promise<RebuildReadModelResult>;
  readonly onRedacted: Redactions["onRedacted"];
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
}

export interface AppRedactions {
  readonly redactions: Redactions;
  readonly scrubs: RedactionScrubs;
}

export interface CreateRedactionsFunction {
  (args: CreateRedactionsArgs): AppRedactions;
}

export const createRedactions: CreateRedactionsFunction = ({
  aggregates,
  processes: processDefinitions,
  readModels,
  stores,
  serving,
  settledScrubs,
  written,
  recipients,
  intentions,
  wrapping,
  forgetLedger,
  walked,
  heldAtStart,
  rebuild,
  onRedacted,
  config,
  ids,
  clock,
  logger,
}) => {
  const { concurrencyRetries } = config.runtime.commands;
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
  // Whether code of other marks runs now, as in a rolling deploy, as the backfill's walk tells it.
  const othersRunning = async (): Promise<boolean> =>
    othersRunningOf(await written.checkpointStore.list());
  return {
    redactions,
    scrubs: {
      advance: async ({ position, types: reached }) => {
        if (await scrubWaits({ aggregates, types: reached, heldAtStart, othersRunning })) {
          return "waiting";
        }
        // A scrub scheduled before a rename names its types as they were stored.
        const types = reached.map((type) => qualifiedUnderCurrentName(aggregates, type));
        for (const { name, storage: own, layout, projectionsByEvent } of readModels) {
          const personal = layout.personal.length > 0;
          const derives = types.some((type) => (projectionsByEvent[type]?.length ?? 0) > 0);
          if (!personal && !derives) continue;
          const checkpoints = await own.checkpointStore.list();
          const at = (subscriber: string): number =>
            checkpoints.find((checkpoint) => checkpoint.subscriber === subscriber)?.position ?? -1;
          // The live table hides the person's values once it projected the redaction.
          if (personal && at(projectionSubscriberName(name)) < position) return "waiting";
          if (!derives) {
            if (!rebuildsPassed({ checkpoints, name, position })) return "waiting";
            continue;
          }
          if (at(rebuiltMark(name)) >= position) continue;
          // A rebuild under way that started before the redaction hides the person's values in
          // its shadow as it projects it, and another one follows it.
          try {
            await rebuild(name, {
              maxEvents: config.runtime.dispatcher.batchSize * REDACTION_REBUILD_BATCHES,
            });
          } catch (error) {
            // Another instance's slice, or a rebuild run by hand, took over and goes on.
            if (!(error instanceof RebuildSupersededError)) throw error;
          }
          return "progressed";
        }
        // Code serving read models this code does not know of, as in a rolling deploy, passes them
        // on its own.
        await serving.passed(position);
        return (await serving.behind(position)) ? "waiting" : "ready";
      },
      settle: async (entry) => {
        const { position, types } = entry.command.payload as RedactionScrubPayload;
        await markUnredacted({ stores, position });
        // Code that came back since `advance` read its row is waited for.
        if (
          !(await serving.decide(position, (checkpoints) =>
            recordSettled({ checkpoints, position, types }),
          ))
        ) {
          return false;
        }
        await settleRedaction({
          redactions,
          entry,
          batchSize: config.runtime.dispatcher.batchSize,
        });
        await serving.settled(position);
        return true;
      },
      serve: async () => {
        await serving.renew();
        await settledScrubs
          .step(config.runtime.dispatcher.batchSize * REDACTION_REBUILD_BATCHES)
          .catch((error: unknown) => {
            logger.error("a read model a redaction's scrub left behind could not be rebuilt", {
              error,
            });
          });
      },
    },
  };
};
