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
