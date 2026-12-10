import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { checkPayload } from "./check-payload.ts";
import type { ScheduledCommandSample } from "./format.ts";
import type { StoredSampleProblem } from "./problem.ts";

export interface CheckCommandSamplesArgs {
  readonly aggregates: Pick<AggregatesRuntime, "commandLineage">;
  readonly samples: readonly ScheduledCommandSample[];
}

export interface CheckCommandSamplesFunction {
  (args: CheckCommandSamplesArgs): readonly StoredSampleProblem[];
}

export const checkCommandSamples: CheckCommandSamplesFunction = ({ aggregates, samples }) =>
  samples.flatMap((sample, index): readonly StoredSampleProblem[] => {
    const { type, schemaVersion } = sample;
    const about = { kind: "scheduledCommand", type, schemaVersion, index } as const;
    const of = aggregates.commandLineage.get(type);
    if (of === undefined) {
      return [
        {
          ...about,
          reason: "unknown",
          message: `${type} is not a command of this code, nor a former name of one`,
        },
      ];
    }
    return checkPayload({
      shape: of.command,
      schemaVersion,
      value: sample.payload,
      context: { type, aggregateId: sample.aggregateId, timestamp: sample.timestamp },
    }).map((problem) => ({ ...about, ...problem }));
  });
