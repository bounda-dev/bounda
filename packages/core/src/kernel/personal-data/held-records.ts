import type { StorageTransaction } from "../../adapter/adapter.ts";
import type { StoredDeadLetter } from "../../adapter/storage/dead-letter-store.ts";
import type { ScheduledCommand } from "../../adapter/storage/scheduler.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { isRetiredType } from "../aggregate/build-aggregates.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { unreadOf } from "../aggregate/unread.ts";
import {
  letterCommandOf,
  type StoredCommand,
  scheduledCommandOf,
} from "../command/stored-commands.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import { processOfStream } from "../process/lifecycle.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { sameValueText } from "../shared/value-search.ts";
import type { PersonalCategories } from "./categories.ts";
import { olderCommandShapeOf } from "./command-shapes.ts";
import { endedCommandId } from "./ended-moves.ts";
import { commandOwner, eventOwner, STORED_AT } from "./field-categories.ts";
import type { PersonalMarks } from "./marks.ts";
import { type OlderShape, olderShapeOf } from "./older-shapes.ts";
import { commandPlaces, eventPlaces } from "./places.ts";
import { lifecycleStateOf } from "./process-state.ts";
import type { FieldPlaces } from "./sealed-place.ts";

export interface PlacedValuesArgs {
  readonly categories: PersonalCategories;
  readonly aggregates: AggregatesRuntime;
  readonly processes: Pick<ProcessesRuntime, "byName">;
}

export type Held = Readonly<Record<string, unknown>>;

// An event, a scheduled command or the dead letter of one, as what places the values it holds reads
// it.
export interface HeldRecord {
  // As the note of what a move ended names it.
  readonly id: string;
  // What the ids of its fields start with.
  readonly owner: string;
  readonly marks: PersonalMarks;
  readonly held: Held;
  readonly places: FieldPlaces;
  // The shapes one stored in an older shape takes.
  readonly older: () => OlderShape | null;
  readonly timestamp: string;
  readonly position: number;
  readonly schemaVersion: number;
  // Whether it waits in a store of commands, which a walk goes through past every event.
  readonly stored?: boolean;
  written(sealed: Held): unknown;
}

interface EventRecordFunction {
  (declared: PlacedValuesArgs, event: StoredEvent): HeldRecord | null;
}

// `null` for one that marks nothing, and for one newer code wrote, which has where its values are.
export const eventRecord: EventRecordFunction = ({ aggregates, processes }, event) => {
  const owner = eventOwner({ aggregates, processes }, event);
  if (
    owner === null ||
    unreadOf(event) !== undefined ||
    isRetiredType(aggregates, event.aggregateType, event.type)
  ) {
    return null;
  }
  const process = processOfStream(event.aggregateType);
  const marks =
    process === null
      ? aggregates.byName[event.aggregateType]?.eventsByType[event.type]?.personal
      : processes.byName[process]?.personal;
  const held = process === null ? event.payload : lifecycleStateOf(event.payload);
  if (marks === undefined || marks === null || !isRecord(held)) return null;
  return {
    id: event.id,
    owner,
    marks,
    held,
    places: eventPlaces(aggregates, event),
    older: () => olderShapeOf({ event, aggregates }),
    timestamp: event.timestamp,
    position: event.position,
    schemaVersion: event.metadata.schemaVersion,
    written: (sealed) =>
      process === null
        ? { ...held, ...sealed }
        : { ...(event.payload as object), state: { ...held, ...sealed } },
  };
};

interface CommandRecordFunction {
  (declared: PlacedValuesArgs, stored: StoredCommand, payload: unknown): HeldRecord | null;
}

const commandRecord: CommandRecordFunction = ({ aggregates }, stored, payload) => {
  const of = aggregates.commandLineage.get(stored.type);
  const marks = of?.command.personal ?? null;
  if (of === undefined || marks === null || !isRecord(payload)) return null;
  if (stored.schemaVersion > of.command.schemaVersion) return null;
  return {
    id: endedCommandId(stored.dedupeKey),
    owner: commandOwner(of),
    marks,
    held: payload,
    places: commandPlaces(stored),
    older: () => olderCommandShapeOf({ of, stored }),
    timestamp: stored.timestamp,
    position: STORED_AT,
    schemaVersion: stored.schemaVersion,
    stored: true,
    written: (sealed) => ({ ...payload, ...sealed }),
  };
};

export const scheduledRecord = (
  declared: PlacedValuesArgs,
  entry: ScheduledCommand,
): HeldRecord | null => commandRecord(declared, scheduledCommandOf(entry), entry.command.payload);

export const letterRecord = (
  declared: PlacedValuesArgs,
  letter: StoredDeadLetter,
): HeldRecord | null =>
  letter.kind === "scheduled"
    ? commandRecord(declared, letterCommandOf(letter), letter.payload)
    : null;

export interface HoldsCommandFunction {
  (
    transaction: Pick<StorageTransaction, "scheduler">,
    dedupeKey: string,
    payload: unknown,
  ): Promise<boolean>;
}

// Whether a command is stored as it was just written again: one that ran or was replaced since it
// was read is left as it is.
export const holdsCommand: HoldsCommandFunction = async ({ scheduler }, dedupeKey, payload) => {
  const stored = await scheduler.get(dedupeKey);
  return stored !== null && sameValueText(stored.command.payload) === sameValueText(payload);
};
