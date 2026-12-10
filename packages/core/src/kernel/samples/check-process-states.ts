import { isRetiredProcess } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { checkPayload } from "./check-payload.ts";
import type { ProcessStateSample } from "./format.ts";
import type { StoredSampleProblem } from "./problem.ts";

export interface CheckProcessStateSamplesArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName"> &
    Partial<Pick<AggregatesRuntime, "retiredAggregates">>;
  readonly samples: readonly ProcessStateSample[];
}

export interface CheckProcessStateSamplesFunction {
  (args: CheckProcessStateSamplesArgs): readonly StoredSampleProblem[];
}

export const checkProcessStateSamples: CheckProcessStateSamplesFunction = ({
  aggregates,
  samples,
}) =>
  samples.flatMap((sample, index): readonly StoredSampleProblem[] => {
    const { aggregateType, process, schemaVersion } = sample;
    const about = {
      kind: "processState",
      aggregateType,
      type: process,
      schemaVersion,
      index,
    } as const;
    // A retired process, or one of a retired aggregate, is read as stored and has no schema.
    if (isRetiredProcess(aggregates, `${aggregateType}.${process}`)) return [];
    const shape = aggregates.byName[aggregateType]?.processStates[process];
    if (shape === undefined) {
      return [
        {
          ...about,
          reason: "unknown",
          message: `${aggregateType}.${process} is not a process of this code, nor a former name of one`,
        },
      ];
    }
    return checkPayload({
      shape,
      schemaVersion,
      value: sample.state,
      context: {
        type: sample.type,
        aggregateId: sample.aggregateId,
        timestamp: sample.timestamp,
        version: sample.version,
      },
    }).map((problem) => ({ ...about, ...problem }));
  });
