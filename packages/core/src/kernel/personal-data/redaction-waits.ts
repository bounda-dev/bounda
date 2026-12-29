import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { RedactedEvent } from "../../modules/bounda-events.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { stateHistoryOf } from "../aggregate/stored-types.ts";
import { needsUpcastRewrite } from "./resealing.ts";

const WAITS_ROW = "redaction-waits:";

export interface WaitingIntention {
  readonly eventId: string;
  readonly forgottenAt: string;
}

export interface WaitsRowOfFunction {
  (intention: WaitingIntention, eventId: string): string;
}

// The checkpoint row by which a redaction that waits holds the backfill off one of its events, at
// that event's position: written in its current shape, the event would be stored past the schema
// version the redaction names its fields in, which nothing maps back. Named after the intention,
// by which the tidy finds it gone.
export const waitsRowOf: WaitsRowOfFunction = ({ eventId, forgottenAt }, event) =>
  `${WAITS_ROW}${JSON.stringify([forgottenAt, eventId, event])}`;

export interface DropWaitsRowsArgs {
  readonly checkpoints: Pick<CheckpointStore, "get" | "remove">;
  readonly intention: WaitingIntention;
  readonly targets: readonly Pick<RedactedEvent, "id">[];
}

export interface DropWaitsRowsFunction {
  (args: DropWaitsRowsArgs): Promise<void>;
}

// Removes the rows by which the intention held the backfill off its events, once it no longer waits.
export const dropWaitsRows: DropWaitsRowsFunction = async ({ checkpoints, intention, targets }) => {
  for (const { id } of targets) {
    const row = waitsRowOf(intention, id);
    if ((await checkpoints.get(row)) > 0) await checkpoints.remove(row);
  }
};

export interface WaitingIntentionOfFunction {
  (subscriber: string): WaitingIntention | null;
}

const namesOf = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

// What a waits row names, `null` for any other row, or one the runtime never wrote.
const waitsNamed = (
  subscriber: string,
): { readonly intention: WaitingIntention; readonly event: string } | null => {
  if (!subscriber.startsWith(WAITS_ROW)) return null;
  const named = namesOf(subscriber.slice(WAITS_ROW.length));
  if (!Array.isArray(named) || named.length !== 3) return null;
  const [forgottenAt, eventId, event] = named as readonly unknown[];
  return typeof forgottenAt === "string" && typeof eventId === "string" && typeof event === "string"
    ? { intention: { eventId, forgottenAt }, event }
    : null;
};

// The intention a checkpoint row is a waits row of, `null` for any other row, or one the runtime
// never wrote.
export const waitingIntentionOf: WaitingIntentionOfFunction = (subscriber) =>
  waitsNamed(subscriber)?.intention ?? null;

export interface HeldBackPositionsFunction {
  (rows: readonly Checkpoint[]): ReadonlySet<number>;
}

// The positions of the events waiting redactions hold the backfill off, as the rows list them.
export const heldBackPositions: HeldBackPositionsFunction = (rows) =>
  new Set(
    rows
      .filter(({ subscriber }) => subscriber.startsWith(WAITS_ROW))
      .map(({ position }) => position),
  );

export interface HeldBackEventsFunction {
  (rows: readonly Checkpoint[], but: ReadonlySet<string>): ReadonlySet<string>;
}

// The ids of the events the rows hold back for a redaction that waits, but those of the intentions
// given.
export const heldBackEvents: HeldBackEventsFunction = (rows, but) =>
  new Set(
    rows.flatMap(({ subscriber }) => {
      const waiting = waitsNamed(subscriber);
      return waiting === null || but.has(waiting.intention.eventId) ? [] : [waiting.event];
    }),
  );

export interface HoldsBackArgs {
  readonly aggregates: AggregatesRuntime;
  readonly target: RedactedEvent;
  readonly event: StoredEvent;
}

export interface HoldsBackFunction {
  (args: HoldsBackArgs): boolean;
}

// Whether a redaction that waits holds the backfill off the target's event: the walk would write it
// in the shape of this code's version, past the one the target names its fields in by then, as
// `current` names them once the event is stored at its version.
export const holdsBack: HoldsBackFunction = ({ aggregates, target, event }) => {
  const { aggregateType, type } = event;
  const runtime =
    stateHistoryOf({ aggregates, aggregateType, type }) ??
    aggregates.byName[aggregateType]?.eventsByType[type];
  if (runtime === undefined || !needsUpcastRewrite({ event, aggregates })) return false;
  const written = runtime.schemaVersion;
  const named =
    target.current !== undefined && written >= target.current.schemaVersion
      ? target.current.schemaVersion
      : target.schemaVersion;
  return named !== undefined && named < written;
};
