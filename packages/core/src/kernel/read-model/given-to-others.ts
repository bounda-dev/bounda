import type { Checkpoint, CheckpointStore } from "../../adapter/storage/checkpoint-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { qualifiedUnderCurrentName } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "../personal-data/marks.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { qualifiedEventType } from "../shared/qualified-event.ts";
import { digest } from "./fingerprint.ts";
import { sealsUnder } from "./seal-marks.ts";
import type { PersonalWrite } from "./sealed-rows.ts";

export interface GivenPrefixFunction {
  (readModel: string): string;
}

export const givenPrefix: GivenPrefixFunction = (readModel) => `read-model:gives:${readModel}:`;

// Set to 1 for a table whose projection noted, since it started to fill, whose rows its events gave
// personal values to.
export const givenKnownMark: GivenPrefixFunction = (readModel) =>
  `read-model:gives-known:${readModel}`;

// The same of what a rebuild under way projected, which takes their place with its table.
export const shadowGivenPrefix: GivenPrefixFunction = (readModel) =>
  `read-model:rebuild-gives:${readModel}:`;

export const shadowGivenKnownMark: GivenPrefixFunction = (readModel) =>
  `read-model:rebuild-gives-known:${readModel}`;

// Per type under a prefix: the position of the first event of it that gave one to a row of someone it
// does not name, or that names nobody.
const OTHERS = "others:";
// And, for those it gave to the rows of whom it names, what `ownMark` says of the marks then.
const OWN = "own:";
// Of a type that gave them under marks that say it otherwise.
const SEVERAL = 1;

type Marks = PersonalMarks | null;

// Which field names the person, and the category of the column the value went in: later marks may say
// either is another, and then the row does not.
const ownMark = (marks: PersonalMarks, category: string): number =>
  SEVERAL + 1 + Number.parseInt(digest(JSON.stringify([marks.person, category])).slice(0, 8), 16);

const marksOf = (
  aggregates: Pick<AggregatesRuntime, "byName">,
  aggregateType: string,
  type: string,
): Marks => aggregates.byName[aggregateType]?.eventsByType[type]?.personal ?? null;

const namedIn = (marks: PersonalMarks, { payload, aggregateId }: StoredEvent): string | null => {
  if (marks.person === null) return aggregateId;
  return isRecord(payload) ? personNamedBy(payload[marks.person]) : null;
};

export interface Giving {
  // Of a personal value the event gave a row, `null` for one written through the driver.
  onGiven(event: StoredEvent, write: PersonalWrite | null): void;
  // In the transaction that writes the rows.
  note(checkpoints: Pick<CheckpointStore, "get" | "set">): Promise<void>;
}

export interface CreateGivingArgs {
  // Of the rows it notes in.
  readonly prefix: string;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface CreateGivingFunction {
  (args: CreateGivingArgs): Giving;
}

// Notes which types gave a personal value to someone else's row, for one batch: a rebuild asked by a
// seal of what they held in the clear is needed for those alone.
export const createGiving: CreateGivingFunction = ({ prefix, aggregates }) => {
  const others = new Map<string, number>();
  const own = new Map<string, number>();
  return {
    onGiven: (event, write) => {
      const { aggregateType, type, position } = event;
      const marks = marksOf(aggregates, aggregateType, type);
      const qualified = qualifiedEventType(aggregateType, type);
      if (marks === null || !write?.held || namedIn(marks, event) !== write.person) {
        others.set(qualified, Math.min(others.get(qualified) ?? position, position));
        return;
      }
      const mark = ownMark(marks, write.category);
      own.set(qualified, (own.get(qualified) ?? mark) === mark ? mark : SEVERAL);
    },
    note: async (checkpoints) => {
      for (const [type, position] of others) {
        const row = `${prefix}${OTHERS}${type}`;
        if ((await checkpoints.get(row)) === 0) await checkpoints.set(row, position);
      }
      for (const [type, mark] of own) {
        const row = `${prefix}${OWN}${type}`;
        const held = await checkpoints.get(row);
        if (held !== mark && held !== SEVERAL)
          await checkpoints.set(row, held === 0 ? mark : SEVERAL);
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
  // Of a type under its current name, and the last event a seal may have reached.
  (args: GivesOthersArgs): (qualified: string, through: number) => boolean;
}

// Whether an event of the type up to there may have given a personal value to a row that does not say
// whom these marks say it is of, and in which category, under whatever name the type had then.
export const givesOthers: GivesOthersFunction = ({ rows, readModel, aggregates }) => {
  const known = givenKnownMark(readModel);
  if (!rows.some(({ subscriber, position }) => subscriber === known && position !== 0)) {
    return () => true;
  }
  const under = (kind: string) =>
    [...sealsUnder(rows, `${givenPrefix(readModel)}${kind}`)].map(([stored, value]) => ({
      type: qualifiedUnderCurrentName(aggregates, stored),
      value,
    }));
  const others = under(OTHERS);
  const own = under(OWN);
  return (qualified, through) => {
    if (others.some(({ type, value }) => type === qualified && value <= through)) return true;
    // An event type never holds a dot.
    const dot = qualified.lastIndexOf(".");
    const marks = marksOf(aggregates, qualified.slice(0, dot), qualified.slice(dot + 1));
    const categories = new Set(marks?.fields.map((field) => fieldCategory(marks, field)));
    const [category] = categories;
    const mark =
      marks === null || category === undefined || categories.size > 1
        ? null
        : ownMark(marks, category);
    return own.some(({ type, value }) => type === qualified && value !== mark);
  };
};
