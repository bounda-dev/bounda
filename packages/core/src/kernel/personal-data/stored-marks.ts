import type {
  EventTypeMarks,
  RecordedPersonalMarks,
  StoredEventTypeMarks,
} from "../../adapter/storage/event-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { digest } from "../read-model/fingerprint.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { isSealed } from "./crypto.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "./marks.ts";

/**
 * The sets of marks the store recorded for event types, as a start read them.
 */
export interface StoredMarks {
  /**
   * Every set recorded for the type, in the order first recorded; `null` for one that marked
   * nothing.
   */
  of(aggregateType: string, type: string): readonly (PersonalMarks | null)[];
  /**
   * Whether a set of any type marks a field `personal`: its events may hold values sealed under
   * keys, whatever the registry marks now.
   */
  readonly personalFields: boolean;
  /**
   * Whether a set of any type marks a field `personal` or `person`.
   */
  readonly personalData: boolean;
}

export const NO_STORED_MARKS: StoredMarks = {
  of: () => [],
  personalFields: false,
  personalData: false,
};

export interface StoredMarksOfFunction {
  (sets: readonly StoredEventTypeMarks[]): StoredMarks;
}

export const storedMarksOf: StoredMarksOfFunction = (sets) => {
  const byType = new Map<string, (PersonalMarks | null)[]>();
  for (const { aggregateType, type, marks } of sets) {
    const key = JSON.stringify([aggregateType, type]);
    byType.set(key, [...(byType.get(key) ?? []), marks]);
  }
  return {
    of: (aggregateType, type) => byType.get(JSON.stringify([aggregateType, type])) ?? [],
    personalFields: sets.some(({ marks }) => (marks?.fields.length ?? 0) > 0),
    personalData: sets.some(({ marks }) => marks !== null),
  };
};

export interface CanonicalMarksFunction {
  (marks: PersonalMarks): readonly [string | null, readonly (string | readonly string[])[]];
}

/**
 * The form that tells two sets of marks apart: whom they name and each field with its category,
 * one of the default category named as it was before categories existed.
 */
export const canonicalMarks: CanonicalMarksFunction = (marks) => [
  marks.person,
  [...marks.fields].sort().map((field) => {
    const category = fieldCategory(marks, field);
    return category === DEFAULT_PERSONAL_CATEGORY ? field : [field, category];
  }),
];

export interface MarksSetFingerprintFunction {
  (marks: PersonalMarks | null): string;
}

/**
 * What `recordMarks` keys a type's set by: equal marks give equal fingerprints, and a type that
 * marks nothing has one too.
 */
export const marksSetFingerprint: MarksSetFingerprintFunction = (marks) =>
  digest(JSON.stringify(marks === null ? null : canonicalMarks(marks)));

const recorded = (marks: PersonalMarks | null): RecordedPersonalMarks | null => {
  if (marks === null) return null;
  const fields = [...marks.fields].sort();
  return {
    person: marks.person,
    fields,
    categories: Object.fromEntries(fields.map((field) => [field, fieldCategory(marks, field)])),
  };
};

export interface CurrentMarkSetsFunction {
  (aggregates: AggregatesRuntime): readonly EventTypeMarks[];
}

/**
 * The set of marks every event type of the registry has, one that marks nothing included: what a
 * start records.
 */
export const currentMarkSets: CurrentMarkSetsFunction = (aggregates) =>
  Object.values(aggregates.byName).flatMap((aggregate) =>
    Object.values(aggregate.eventsByType).map((event) => ({
      aggregateType: aggregate.name,
      type: event.type,
      fingerprint: marksSetFingerprint(event.personal),
      marks: recorded(event.personal),
    })),
  );

export interface WithStoredMarksFunction {
  (aggregates: AggregatesRuntime, sets: readonly StoredEventTypeMarks[]): AggregatesRuntime;
}

export const withStoredMarks: WithStoredMarksFunction = (aggregates, sets) => ({
  ...aggregates,
  storedMarks: storedMarksOf(sets),
});

/**
 * What the sets recorded for a retired type mark of one of its events: `marks`, under the one
 * person the event names, and `elsewhere`, the fields a set marks for another person, or for none,
 * that hold a value in the clear.
 */
export interface RetiredMarks {
  readonly marks: PersonalMarks | null;
  readonly elsewhere: readonly string[];
}

export interface RetiredMarksOfArgs {
  readonly sets: readonly (PersonalMarks | null)[];
  /**
   * As the store holds it, or as it was handed out: its person field is never sealed.
   */
  readonly event: StoredEvent;
}

export interface RetiredMarksOfFunction {
  (args: RetiredMarksOfArgs): RetiredMarks;
}

const merged = (sets: readonly PersonalMarks[]): PersonalMarks => {
  const fields: string[] = [];
  const categories: Record<string, string> = {};
  for (const set of sets) {
    for (const field of set.fields) {
      if (fields.includes(field)) continue;
      fields.push(field);
      categories[field] = fieldCategory(set, field);
    }
  }
  return { person: sets[0]?.person ?? null, fields, categories };
};

/**
 * Every set counts, so none is lost to the order instances started in. The event keeps the one
 * person it names, or else the one the newest set that names somebody names; a field takes its
 * category from the newest set that marks it for that person, since the order sets were recorded
 * in is the order deploys rolled forward in. `marks.person` is the field of the newest of them.
 */
export const retiredMarksOf: RetiredMarksOfFunction = ({ sets, event }) => {
  const newestFirst = sets.filter((set) => set !== null).reverse();
  if (newestFirst.length === 0) return { marks: null, elsewhere: [] };
  const payload = isRecord(event.payload) ? event.payload : {};
  const named = (set: PersonalMarks): string | null =>
    set.person === null ? event.aggregateId : personNamedBy(payload[set.person]);
  const person =
    event.person ?? newestFirst.map(named).find((candidate) => candidate !== null) ?? null;
  if (person === null) return { marks: merged(newestFirst), elsewhere: [] };
  const own = newestFirst.filter((set) => named(set) === person);
  const marks = own.length === 0 ? null : merged(own);
  const elsewhere = [
    ...new Set(
      newestFirst
        .filter((set) => !own.includes(set))
        .flatMap((set) => set.fields)
        .filter(
          (field) =>
            marks?.fields.includes(field) !== true &&
            payload[field] !== undefined &&
            payload[field] !== null &&
            !isSealed(payload[field]),
        ),
    ),
  ];
  return { marks, elsewhere };
};

export interface EventMarksOfArgs {
  readonly aggregates: AggregatesRuntime;
  readonly event: StoredEvent;
}

export interface EventMarksOfFunction {
  (args: EventMarksOfArgs): PersonalMarks | null;
}

/**
 * What an event's type marks of it: its schema's marks, or, for a type its aggregate retired, what
 * the sets the store recorded for it mark of this event; `null` for one of an aggregate the
 * runtime does not know.
 */
export const eventMarksOf: EventMarksOfFunction = ({ aggregates, event }) => {
  const aggregate = aggregates.byName[event.aggregateType];
  if (aggregate === undefined) return null;
  if (aggregate.retired.has(event.type)) {
    return retiredMarksOf({
      sets: aggregates.storedMarks.of(event.aggregateType, event.type),
      event,
    }).marks;
  }
  return aggregate.eventsByType[event.type]?.personal ?? null;
};
