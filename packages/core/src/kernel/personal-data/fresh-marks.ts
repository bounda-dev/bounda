import type { EventStore } from "../../adapter/storage/event-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { everyAggregate, isRetiredType } from "../aggregate/build-aggregates.ts";
import { checkNullReads } from "../aggregate/null-reads.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { checkRetiredMarks } from "../aggregate/stored-types.ts";
import { personOfEvent } from "./persons.ts";
import { withStoredMarks } from "./stored-marks.ts";

export interface WithFreshMarksArgs {
  /**
   * The store to read, inside the transaction that writes by what it reads when there is one.
   */
  readonly eventStore: Pick<EventStore, "marksOf" | "types" | "lineageNames">;
  readonly aggregates: AggregatesRuntime;
}

export interface WithFreshMarksFunction {
  (args: WithFreshMarksArgs): Promise<AggregatesRuntime>;
}

/**
 * The aggregates with the sets of marks the store holds now, for what resolves a retired type's
 * fields: a walk of other code that caught up alone since the start may have sealed every value
 * under another of its sets. Throws `ConfigurationError` with the start's message once they no
 * longer settle a retired type's fields. The aggregates as given for a registry that retires no
 * type, aggregate or process.
 */
export const withFreshMarks: WithFreshMarksFunction = async ({ eventStore, aggregates }) => {
  if (
    aggregates.retiredAggregates.length === 0 &&
    everyAggregate(aggregates).every(
      ({ retired, retiredProcesses }) => retired.size === 0 && retiredProcesses.size === 0,
    )
  ) {
    return aggregates;
  }
  const fresh = withStoredMarks(aggregates, await eventStore.marksOf());
  checkRetiredMarks({
    types: await eventStore.types(),
    aggregates: fresh,
    lineageNames: await eventStore.lineageNames(),
  });
  checkNullReads({ aggregates: fresh });
  return fresh;
};

export interface PersonOfEventNowArgs extends WithFreshMarksArgs {
  /**
   * As it was handed out.
   */
  readonly event: StoredEvent;
}

export interface PersonOfEventNowFunction {
  (args: PersonOfEventNowArgs): Promise<string | null>;
}

/**
 * `personOfEvent`, a retired type's by the sets the store holds now, as `withFreshMarks` reads
 * them: what a failure is sealed for. Reads nothing for any other type.
 */
export const personOfEventNow: PersonOfEventNowFunction = async ({
  eventStore,
  aggregates,
  event,
}) =>
  personOfEvent({
    aggregates: isRetiredType(aggregates, event.aggregateType, event.type)
      ? await withFreshMarks({ eventStore, aggregates })
      : aggregates,
    event,
  });
