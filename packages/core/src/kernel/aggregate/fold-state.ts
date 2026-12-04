import { ConfigurationError } from "../../contracts/errors.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { StoredMarks } from "../personal-data/stored-marks.ts";
import { isRecord, mergeFields } from "../shared/merge-fields.ts";
import type { AggregateRuntime, EventRuntime } from "./runtime.ts";
import { retiredOpenerProblem } from "./stored-types.ts";

export interface FoldStateArgs {
  readonly aggregate: AggregateRuntime;
  /**
   * What the store recorded of the event types: which a retired one exported `begin` in.
   */
  readonly storedMarks: Pick<StoredMarks, "begins">;
  readonly events: readonly StoredEvent[];
  /**
   * Where to fold from, a snapshot's state: `events` are then the ones after it. Left out, the
   * fold starts from the aggregate's initial state.
   */
  readonly from?: FoldedState;
}

export interface FoldedState {
  readonly state: object;
  // A system event never opens the aggregate.
  readonly created: boolean;
  // Whether the fold met the stream's opening, the first event the runtime did not write: a
  // retired one it skipped included, which leaves `created` as it was.
  readonly opened: boolean;
  // The opening event, when it has no `begin` but another event of the aggregate does: a stream
  // written before `begin` moved.
  readonly openedWithout: string | null;
}

export interface FoldStateFunction {
  (args: FoldStateArgs): FoldedState;
}

const runtimeOf = (aggregate: AggregateRuntime, event: StoredEvent): EventRuntime => {
  const runtime = aggregate.eventsByType[event.type];
  if (runtime === undefined) {
    throw new ConfigurationError(
      `Aggregate "${aggregate.name}" has no event module for stored event "${event.type}"`,
    );
  }
  return runtime;
};

const merged = (
  aggregate: AggregateRuntime,
  event: StoredEvent,
  state: object,
  returned: unknown,
): object => {
  if (returned === undefined) return state;
  if (isRecord(returned)) return mergeFields(state, returned);
  throw new ConfigurationError(
    `Aggregate "${aggregate.name}" folded "${event.type}" into a state that is not an object`,
  );
};

/**
 * System events, such as a failed scheduled command, carry no state and are skipped, so they never
 * open the aggregate; so are the events of a type the aggregate retired, but one that opened the
 * stream, the first event the runtime did not write, refuses the fold with a `ConfigurationError`
 * where a start refuses it, as `retiredOpenerProblem` tells: an instance of earlier code wrote it
 * after this one started. Any other event the aggregate does not define is a configuration error:
 * its module no longer exists. An event without the function its place calls for (`begin` to
 * open, `evolve` after) gets the one it has, since the pipeline only stores such a stream if it
 * predates the event's `begin`.
 */
export const foldState: FoldStateFunction = ({ aggregate, storedMarks, events, from }) => {
  let state = from?.state ?? aggregate.initialState;
  let created = from?.created ?? false;
  let openedWithout: string | null = from?.openedWithout ?? null;
  let opened = from?.opened ?? false;
  for (const event of events) {
    if (event.metadata.system) continue;
    const first = !opened;
    opened = true;
    if (aggregate.retired.has(event.type)) {
      const problem = first
        ? retiredOpenerProblem({
            aggregate,
            storedMarks,
            aggregateType: aggregate.name,
            type: event.type,
          })
        : null;
      if (problem !== null) throw new ConfigurationError(problem);
      continue;
    }
    const runtime = runtimeOf(aggregate, event);
    const fold =
      (!created && runtime.begin !== null) || runtime.evolve === null
        ? runtime.begin?.({ event })
        : runtime.evolve({ state, event });
    if (!created && runtime.begin === null && aggregate.opensWithBegin) openedWithout = event.type;
    state = merged(aggregate, event, state, fold);
    created = true;
  }
  return { state, created, opened, openedWithout };
};
