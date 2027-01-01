import type { SkippedEvents, StoredEventType } from "../../adapter/storage/event-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { BOUNDA_AGGREGATE } from "../../modules/bounda-events.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { holdsUnsealed } from "../personal-data/event-store.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import type { ReadModelRuntime } from "./build-read-models.ts";

const LIFECYCLE = qualifiedEventType(BOUNDA_AGGREGATE, "");

export interface ProjectsAnyFunction {
  (readModel: Pick<ReadModelRuntime, "projectionsByEvent">): boolean;
}

// The rows of a read model that projects none of the app's own events are the app's to write: no
// rebuild fills them.
export const projectsAny: ProjectsAnyFunction = ({ projectionsByEvent }) =>
  Object.entries(projectionsByEvent).some(
    ([type, projections]) => projections.length > 0 && !type.startsWith(LIFECYCLE),
  );

export interface UnsealedAmongFunction {
  (
    events: readonly StoredEvent[],
    readModel: Pick<ReadModelRuntime, "layout" | "projectionsByEvent">,
    aggregates: Pick<AggregatesRuntime, "byName">,
  ): readonly number[];
}

// The positions of the events the read model projects that hold in the clear what the code marks, as
// those written before the mark: what a projection copies of one says of no one. None for a read
// model that holds nothing personal.
export const unsealedAmong: UnsealedAmongFunction = (
  events,
  { layout, projectionsByEvent },
  aggregates,
) =>
  layout.personal.length === 0
    ? []
    : events
        .filter(
          (event) =>
            (projectionsByEvent[qualifiedEventType(event.aggregateType, event.type)]?.length ?? 0) >
              0 && holdsUnsealed(aggregates, event),
        )
        .map(({ position }) => position);

export interface KindsPassedByFunction {
  (args: {
    // What the store's catalogue holds.
    readonly types: readonly StoredEventType[];
    readonly readModel: Pick<ReadModelRuntime, "projectionsByEvent">;
    readonly aggregates: Pick<AggregatesRuntime, "byName">;
  }): SkippedEvents["kinds"];
}

// The kinds of event the read model has no use for, so a rebuild need not read them: those of the
// app that none of its projections takes. Not the runtime's own, since a forgetting or a redaction
// reaches every read model, nor one newer code wrote any event of, which has to stop the rebuild.
export const kindsPassedBy: KindsPassedByFunction = ({ types, readModel, aggregates }) => {
  const passes = ({ aggregateType, type, schemaVersion }: StoredEventType): boolean => {
    const aggregate =
      aggregateType === BOUNDA_AGGREGATE ? undefined : aggregates.byName[aggregateType];
    const current = aggregate?.lineage.get(type)?.type ?? type;
    const runtime = aggregate?.eventsByType[current];
    return (
      runtime !== undefined &&
      schemaVersion <= runtime.schemaVersion &&
      (readModel.projectionsByEvent[qualifiedEventType(aggregateType, current)]?.length ?? 0) === 0
    );
  };
  const keyOf = ({ aggregateType, type }: StoredEventType): string =>
    qualifiedEventType(aggregateType, type);
  const needed = new Set(types.filter((kind) => !passes(kind)).map(keyOf));
  const passed = new Map(
    types.filter((kind) => !needed.has(keyOf(kind))).map((kind) => [keyOf(kind), kind]),
  );
  return [...passed.values()].map(({ aggregateType, type }) => ({ aggregateType, type }));
};
