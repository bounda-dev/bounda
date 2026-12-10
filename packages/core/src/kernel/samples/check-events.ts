import { aggregateNamed } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { checkPayload } from "./check-payload.ts";
import type { EventSample } from "./format.ts";
import type { StoredSampleProblem } from "./problem.ts";

export interface CheckEventSamplesArgs {
  readonly aggregates: Pick<AggregatesRuntime, "byName"> &
    Partial<Pick<AggregatesRuntime, "retiredAggregates">>;
  readonly samples: readonly EventSample[];
}

export interface CheckEventSamplesFunction {
  (args: CheckEventSamplesArgs): readonly StoredSampleProblem[];
}

export const checkEventSamples: CheckEventSamplesFunction = ({ aggregates, samples }) =>
  samples.flatMap((sample, index): readonly StoredSampleProblem[] => {
    const { aggregateType, type, schemaVersion } = sample;
    const about = { kind: "event", aggregateType, type, schemaVersion, index } as const;
    const aggregate = aggregates.byName[aggregateType];
    // A retired aggregate's streams are read as stored and never folded.
    if (aggregate === undefined && aggregateNamed(aggregates, aggregateType) !== undefined) {
      return [];
    }
    const lineage = aggregate?.lineage.get(type);
    if (aggregate === undefined || lineage === undefined) {
      const reason = aggregate === undefined ? `no aggregate "${aggregateType}"` : "no such event";
      return [
        {
          ...about,
          reason: "unknown",
          message: `${aggregateType}.${type} is not known to this code: ${reason}, nor a former name of one`,
        },
      ];
    }
    // A retired event is read as stored and never folded: it has no schema to hold a sample to.
    const runtime = lineage.retired ? undefined : aggregate.eventsByType[lineage.type];
    if (runtime === undefined) return [];
    return checkPayload({
      shape: runtime,
      schemaVersion,
      value: sample.payload,
      context: {
        type,
        aggregateId: sample.aggregateId,
        timestamp: sample.timestamp,
        version: sample.version,
      },
    }).map((problem) => ({ ...about, ...problem }));
  });
