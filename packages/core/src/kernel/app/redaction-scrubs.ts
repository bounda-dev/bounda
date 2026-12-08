import type { ResolvedConfig } from "../../config/types.ts";
import { RebuildSupersededError } from "../../contracts/errors.ts";
import type { Registry } from "../../modules/registry.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { RebuildReadModelOptions } from "../app.ts";
import { type Redactions, settleRedaction } from "../personal-data/redact.ts";
import { type ScrubWaitsArgs, scrubWaits } from "../personal-data/redaction.ts";
import { projectionSubscriberName } from "../projection/runner.ts";
import type { ReadModelsRuntime } from "../read-model/build-read-models.ts";
import {
  REDACTION_REBUILD_BATCHES,
  type RebuildReadModelResult,
  rebuildsPassed,
  rebuiltMark,
} from "../read-model/rebuild.ts";
import type { RedactionScrubs } from "../scheduler/worker.ts";

export interface CreateRedactionScrubsArgs {
  readonly registry: Registry;
  readonly readModels: ReadModelsRuntime;
  readonly aggregates: AggregatesRuntime;
  readonly heldAtStart: ScrubWaitsArgs["heldAtStart"];
  readonly othersRunning: ScrubWaitsArgs["othersRunning"];
  readonly redactions: Redactions;
  readonly rebuild: (
    name: string,
    options?: RebuildReadModelOptions,
  ) => Promise<RebuildReadModelResult>;
  readonly config: ResolvedConfig;
}

export interface CreateRedactionScrubsFunction {
  (args: CreateRedactionScrubsArgs): RedactionScrubs;
}

export const createRedactionScrubs: CreateRedactionScrubsFunction = ({
  registry,
  readModels,
  aggregates,
  heldAtStart,
  othersRunning,
  redactions,
  rebuild,
  config,
}) => ({
  advance: async ({ position, types: reached }) => {
    if (await scrubWaits({ aggregates, types: reached, heldAtStart, othersRunning })) {
      return "waiting";
    }
    // A scrub scheduled before a rename names its types as they were stored.
    const types = reached.map((type) => qualifiedUnderCurrentName(aggregates, type));
    for (const { name, storage: own, layout, projectionsByEvent } of Object.values(
      readModels.byName,
    )) {
      // A read model whose view states it holds no personal data is taken at its word.
      if (registry.readModels[name]?.view.holdsPersonalData === false) continue;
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
      // A rebuild under way that started before the redaction hides the person's values in its
      // shadow as it projects it, and another one follows it.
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
    return "ready";
  },
  settle: (entry) =>
    settleRedaction({
      redactions,
      entry,
      batchSize: config.runtime.dispatcher.batchSize,
    }),
});
