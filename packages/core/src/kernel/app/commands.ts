import type { ResolvedConfig } from "../../config/types.ts";
import type { Clock } from "../../contracts/clock.ts";
import type { CommandRejection } from "../../contracts/command.ts";
import type { IdGenerator } from "../../contracts/ids.ts";
import type { Logger } from "../../contracts/logger.ts";
import type { AggregateLoader } from "../aggregate/load-aggregate.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { type CommandPipeline, createCommandPipeline } from "../command/pipeline.ts";
import type { AppStorage } from "../events/app-event-store.ts";
import type { RecordAccess } from "../personal-data/access.ts";
import { createEarlierAnswers, type EarlierAnswers } from "../personal-data/earlier-answers.ts";
import { marksFingerprint } from "../personal-data/resealing.ts";
import type { PortReturns } from "../ports/returns.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import type { Disclosures } from "../recipients/gate.ts";
import type { WorkVouch } from "../shared/work-vouch.ts";
import type { TracerFunction } from "../telemetry.ts";

export interface CreateCommandsArgs {
  readonly aggregates: AggregatesRuntime;
  readonly processes: ProcessesRuntime;
  readonly loader: AggregateLoader;
  readonly storage: AppStorage;
  readonly disclosures: Disclosures | undefined;
  readonly returns: PortReturns;
  // One list per `runUntilIdle` under way.
  readonly observers: ReadonlySet<CommandRejection[]>;
  readonly recordAccess: RecordAccess;
  readonly config: ResolvedConfig;
  readonly ids: IdGenerator;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly tracer: TracerFunction;
  readonly vouch: WorkVouch;
}

export interface Commands {
  // The fingerprint of what the code marks personal, `null` when it marks nothing.
  readonly marks: string | null;
  readonly earlierAnswers: EarlierAnswers;
  readonly pipeline: CommandPipeline;
}

export interface CreateCommandsFunction {
  (args: CreateCommandsArgs): Commands;
}

export const createCommands: CreateCommandsFunction = ({
  aggregates,
  processes: processDefinitions,
  loader,
  storage,
  disclosures,
  returns,
  observers,
  recordAccess,
  config,
  ids,
  clock,
  logger,
  tracer: appTracer,
  vouch,
}) => {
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
    vouch,
    onRejection: (rejection) => {
      for (const observed of observers) observed.push(rejection);
    },
  });
  return { marks, earlierAnswers, pipeline };
};
