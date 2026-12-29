import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { type PersonalMarks, personNamedBy } from "../personal-data/marks.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import { digest } from "./fingerprint.ts";

export interface GivenPrefixFunction {
  (readModel: string): string;
}

export const givenPrefix: GivenPrefixFunction = (readModel) => `read-model:gives:${readModel}:`;

// Set for a table whose projection noted, since it started to fill, whose rows its events gave
// personal values to.
export const givenKnownMark: GivenPrefixFunction = (readModel) =>
  `read-model:gives-known:${readModel}`;

// A type that gave one to a row of someone it does not name, or whose event names nobody.
const TO_OTHERS = 1;

type Marks = PersonalMarks | null;

// What a type's row holds while it gave personal values to the rows of whom it names alone: the
// field that names them, since later marks may say it is another.
const ownMark = (marks: PersonalMarks): number =>
  TO_OTHERS + 1 + Number.parseInt(digest(JSON.stringify(marks.person)).slice(0, 8), 16);

const marksOf = (
  aggregates: Pick<AggregatesRuntime, "byName">,
  aggregateType: string,
  type: string,
): Marks => aggregates.byName[aggregateType]?.eventsByType[type]?.personal ?? null;

const namedIn = (marks: PersonalMarks, { payload, aggregateId }: StoredEvent): string | null => {
  if (marks.person === null) return aggregateId;
  return typeof payload === "object" && payload !== null
    ? personNamedBy((payload as Readonly<Record<string, unknown>>)[marks.person])
    : null;
};

export interface Giving {
  // Of a personal value the event gave to a row of `person`, `null` when nothing tells whose.
  onGiven(event: StoredEvent, person: string | null): void;
  // In the transaction that writes the rows.
  note(checkpoints: Pick<CheckpointStore, "get" | "set">): Promise<void>;
}

export interface CreateGivingArgs {
  readonly readModel: string;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface CreateGivingFunction {
  (args: CreateGivingArgs): Giving;
}

// Notes which types gave a personal value to someone else's row, for one batch: a rebuild asked by a
// seal of what they held in the clear is needed for those alone.
export const createGiving: CreateGivingFunction = ({ readModel, aggregates }) => {
  const given = new Map<string, number>();
  return {
    onGiven: (event, person) => {
      const { aggregateType, type } = event;
      const marks = marksOf(aggregates, aggregateType, type);
      const own = marks !== null && person !== null && namedIn(marks, event) === person;
      const qualified = qualifiedEventType(aggregateType, type);
      if (given.get(qualified) === TO_OTHERS) return;
      given.set(qualified, own ? ownMark(marks) : TO_OTHERS);
    },
    note: async (checkpoints) => {
      for (const [type, mark] of given) {
        const row = `${givenPrefix(readModel)}${type}`;
        const held = await checkpoints.get(row);
        if (held === mark || held === TO_OTHERS) continue;
        await checkpoints.set(row, held === 0 ? mark : TO_OTHERS);
      }
    },
  };
};

export interface GivesOthersArgs {
  // Every checkpoint of the read model's database.
  readonly rows: readonly Checkpoint[];
  readonly readModel: string;
  readonly aggregates: AggregatesRuntime;
}

export interface GivesOthersFunction {
  // Of a type under its current name.
  (args: GivesOthersArgs): (qualified: string) => boolean;
}

// Whether the type may have given a personal value to a row of someone other than whom these marks
// say it names, under whatever name it had then.
export const givesOthers: GivesOthersFunction = ({ rows, readModel, aggregates }) => {
  if (!rows.some(({ subscriber }) => subscriber === givenKnownMark(readModel))) return () => true;
  const prefix = givenPrefix(readModel);
  const gave = rows.flatMap(({ subscriber, position }) =>
    subscriber.startsWith(prefix) && position !== 0
      ? [{ type: qualifiedUnderCurrentName(aggregates, subscriber.slice(prefix.length)), position }]
      : [],
  );
  return (qualified) => {
    // An event type never holds a dot.
    const dot = qualified.lastIndexOf(".");
    const marks = marksOf(aggregates, qualified.slice(0, dot), qualified.slice(dot + 1));
    return gave.some(
      (one) => one.type === qualified && (marks === null || one.position !== ownMark(marks)),
    );
  };
};
