import { z } from "zod";
import { codePointOrder } from "../../adapter/sql/order.ts";
import type {
  EventTypeMarks,
  RecordedPersonalMarks,
  StoredEventTypeMarks,
} from "../../adapter/storage/event-store.ts";
import { DEFAULT_PERSONAL_CATEGORY } from "../../adapter/storage/personal-key-store.ts";
import type { StoredEvent } from "../../contracts/event.ts";
import { everyAggregate, isRetiredType } from "../aggregate/build-aggregates.ts";
import { lineageIdentityOf } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import type { ProcessesRuntime } from "../process/build-processes.ts";
import {
  PROCESS_STATE_EVENTS,
  processAggregateType,
  processOfStream,
} from "../process/lifecycle.ts";
import { digest } from "../read-model/fingerprint.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { isSealed } from "./crypto.ts";
import { fieldCategory, type PersonalMarks, personNamedBy } from "./marks.ts";
import { lifecycleStateOf } from "./process-state.ts";

/**
 * The sets of marks the store recorded for event types, as a start read them. A type is asked
 * after by any name of its lineage, and answers for every name: what one name recorded before a
 * rename marks the events stored under it as much as what the name of now records.
 */
export interface StoredMarks {
  /**
   * Every set recorded for the type, in the order first recorded; `null` for one that marked
   * nothing.
   */
  of(aggregateType: string, type: string): readonly (RecordedPersonalMarks | null)[];
  /**
   * Of the sets `of` gives, the one a walk of the store last sealed every value under while no
   * instance on other marks ran, the highest `sealedThrough`, the newest of two as high; `null`
   * when no walk did, or when that set marks nothing.
   */
  authority(aggregateType: string, type: string): RecordedPersonalMarks | null;
  /**
   * Whether a set recorded for the type says its module exported `begin`: an event of it that
   * opened a stream set its state up.
   */
  begins(aggregateType: string, type: string): boolean;
  /**
   * Whether a set of any type marks a field `personal`: its events may hold values sealed under
   * keys, whatever the registry marks now.
   */
  readonly personalFields: boolean;
  /**
   * Whether a set of any type marks a field `personal` or `person`.
   */
  readonly personalData: boolean;
  /**
   * Each name a set was recorded under, once, in the order first recorded: those of a retired
   * aggregate are known by them alone.
   */
  readonly kinds: readonly { readonly aggregateType: string; readonly type: string }[];
}

export const NO_STORED_MARKS: StoredMarks = {
  of: () => [],
  authority: () => null,
  begins: () => false,
  personalFields: false,
  personalData: false,
  kinds: [],
};

export interface StoredMarksOfFunction {
  (
    sets: readonly StoredEventTypeMarks[],
    // Whose lineages tell the names of one type apart from another's.
    aggregates: Pick<AggregatesRuntime, "byName">,
  ): StoredMarks;
}

// A walk records its sets sealed under the current name alone, and the store clears the authority
// of a name's other sets only, but a walk seals through a position at least as far as any before
// it, so the highest of the lineage is always the last.
export const storedMarksOf: StoredMarksOfFunction = (sets, aggregates) => {
  const keyOf = (aggregateType: string, type: string): string =>
    JSON.stringify([aggregateType, lineageIdentityOf({ aggregates, aggregateType, type })]);
  const byType = new Map<string, (RecordedPersonalMarks | null)[]>();
  const sealedLast = new Map<string, { marks: RecordedPersonalMarks | null; through: number }>();
  const begun = new Set<string>();
  const kinds = new Map<string, { readonly aggregateType: string; readonly type: string }>();
  for (const { aggregateType, type, marks, sealedThrough, begins } of sets) {
    kinds.set(JSON.stringify([aggregateType, type]), { aggregateType, type });
    const key = keyOf(aggregateType, type);
    byType.set(key, [...(byType.get(key) ?? []), marks]);
    if (begins) begun.add(key);
    const last = sealedLast.get(key);
    if (sealedThrough !== null && (last === undefined || sealedThrough >= last.through)) {
      sealedLast.set(key, { marks, through: sealedThrough });
    }
  }
  return {
    of: (aggregateType, type) => byType.get(keyOf(aggregateType, type)) ?? [],
    authority: (aggregateType, type) => sealedLast.get(keyOf(aggregateType, type))?.marks ?? null,
    begins: (aggregateType, type) => begun.has(keyOf(aggregateType, type)),
    personalFields: sets.some(({ marks }) => (marks?.fields.length ?? 0) > 0),
    personalData: sets.some(({ marks }) => marks !== null),
    kinds: [...kinds.values()],
  };
};

export interface MarksAgreeArgs {
  readonly read: StoredMarks;
  readonly now: StoredMarks;
  readonly aggregateType: string;
  readonly type: string;
}

export interface MarksAgreeFunction {
  (args: MarksAgreeArgs): boolean;
}

/**
 * Whether two reads of the sets the store recorded agree on a type: its sets, in the order
 * recorded, and the one a walk last sealed every value under alone.
 */
export const marksAgree: MarksAgreeFunction = ({ read, now, aggregateType, type }) => {
  const named = (marks: StoredMarks): string =>
    JSON.stringify([
      marks.of(aggregateType, type).map(marksSetFingerprint),
      marksSetFingerprint(marks.authority(aggregateType, type)),
    ]);
  return named(read) === named(now);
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

const recorded = (
  marks: PersonalMarks | null,
  holds: readonly string[] | undefined,
): RecordedPersonalMarks | null => {
  if (marks === null) return null;
  const fields = [...marks.fields].sort();
  return {
    person: marks.person,
    fields,
    categories: Object.fromEntries(fields.map((field) => [field, fieldCategory(marks, field)])),
    ...(holds === undefined ? {} : { holds: [...holds].sort(codePointOrder) }),
  };
};

export interface MarkSetArgs {
  readonly aggregateType: string;
  readonly type: string;
  readonly marks: PersonalMarks | null;
  readonly begins: boolean;
  // The top-level fields of the payload schema; left out where the schema is not at hand.
  readonly holds?: readonly string[];
}

export interface MarkSetFunction {
  (args: MarkSetArgs): EventTypeMarks;
}

/**
 * One set of marks of an event type, keyed as a start records it.
 */
export const markSet: MarkSetFunction = ({ aggregateType, type, marks, begins, holds }) => ({
  aggregateType,
  type,
  fingerprint: marksSetFingerprint(marks),
  marks: recorded(marks, holds),
  begins,
});

export interface CurrentMarkSetsFunction {
  (
    aggregates: AggregatesRuntime,
    processes: Pick<ProcessesRuntime, "all">,
  ): readonly EventTypeMarks[];
}

/**
 * The set of marks every event type of the registry has, one that marks nothing included, with
 * whether its module exports `begin`, and those of the state every process's lifecycle events
 * carry, under each of their types: what a start records, so a type, an aggregate or a process
 * retired later is sealed as it was marked.
 */
export const currentMarkSets: CurrentMarkSetsFunction = (aggregates, processes) => [
  ...everyAggregate(aggregates).flatMap((aggregate) =>
    Object.values(aggregate.eventsByType).map((event) =>
      markSet({
        aggregateType: aggregate.name,
        type: event.type,
        marks: event.personal,
        begins: event.begin !== null,
        // Marks are read from an object's schema alone.
        ...(event.schema instanceof z.ZodObject ? { holds: Object.keys(event.schema.shape) } : {}),
      }),
    ),
  ),
  ...processes.all.flatMap((process) =>
    PROCESS_STATE_EVENTS.map((type) =>
      markSet({
        aggregateType: processAggregateType(process.name),
        type,
        marks: process.personal,
        begins: false,
        ...(process.stateSchema instanceof z.ZodObject
          ? { holds: Object.keys(process.stateSchema.shape) }
          : {}),
      }),
    ),
  ),
];

export interface WithStoredMarksFunction {
  (aggregates: AggregatesRuntime, sets: readonly StoredEventTypeMarks[]): AggregatesRuntime;
}

export const withStoredMarks: WithStoredMarksFunction = (aggregates, sets) => ({
  ...aggregates,
  storedMarks: storedMarksOf(sets, aggregates),
});

/**
 * What the sets recorded for a retired type mark of one of its events: `marks`, under the one
 * person the event names, and `elsewhere`, the fields that hold a value in the clear no set gives
 * one category for that person: those a set marks for another person, or for none, those the set a
 * walk last sealed every value under marks for another person, and those its own sets give
 * different categories with no walk sealed under one of them last.
 */
export interface RetiredMarks {
  readonly marks: PersonalMarks | null;
  readonly elsewhere: readonly string[];
}

export interface RetiredMarksOfArgs {
  readonly sets: readonly (PersonalMarks | null)[];
  /**
   * As `StoredMarks.authority` gives it for the type: one of `sets`, or `null`.
   */
  readonly authority: PersonalMarks | null;
  /**
   * As the store holds it, or as it was handed out: its person field is never sealed.
   */
  readonly event: StoredEvent;
}

export interface RetiredMarksOfFunction {
  (args: RetiredMarksOfArgs): RetiredMarks;
}

const categoryAmong = (
  sets: readonly PersonalMarks[],
  authority: PersonalMarks | null,
  field: string,
): string | null => {
  if (authority?.fields.includes(field) === true) {
    return sets.includes(authority) ? fieldCategory(authority, field) : null;
  }
  const given = new Set(
    sets.filter((set) => set.fields.includes(field)).map((set) => fieldCategory(set, field)),
  );
  return given.size === 1 ? ([...given][0] ?? null) : null;
};

const settled = (
  sets: readonly PersonalMarks[],
  authority: PersonalMarks | null,
): { readonly marks: PersonalMarks; readonly unsettled: readonly string[] } => {
  const fields: string[] = [];
  const categories: Record<string, string> = {};
  const unsettled: string[] = [];
  for (const field of new Set(sets.flatMap((set) => set.fields))) {
    const category = categoryAmong(sets, authority, field);
    if (category === null) {
      unsettled.push(field);
      continue;
    }
    fields.push(field);
    categories[field] = category;
  }
  return { marks: { person: sets[0]?.person ?? null, fields, categories }, unsettled };
};

/**
 * Every set counts, so none is lost to the order instances started in. A field the set a walk last
 * sealed every value under marks is sealed as that walk sealed it, since what it left in the clear
 * was written after: under its category, for the person it names; an event that names another
 * keeps its person and the value its clearness, as that walk left them. Any other field takes the
 * one category every set that marks it for the event's person gives. The event keeps the person it
 * names, or else takes the one that set names, or else the newest set that names somebody names.
 * `marks.person` is the field of the newest set that names it.
 */
export const retiredMarksOf: RetiredMarksOfFunction = ({ sets, authority, event }) => {
  const newestFirst = sets.filter((set) => set !== null).reverse();
  if (newestFirst.length === 0) return { marks: null, elsewhere: [] };
  const payload = isRecord(event.payload) ? event.payload : {};
  const clear = (field: string): boolean =>
    payload[field] !== undefined && payload[field] !== null && !isSealed(payload[field]);
  const named = (set: PersonalMarks): string | null =>
    set.person === null ? event.aggregateId : personNamedBy(payload[set.person]);
  const person =
    event.person ??
    (authority === null ? null : named(authority)) ??
    newestFirst.map(named).find((candidate) => candidate !== null) ??
    null;
  const own = newestFirst.filter((set) => named(set) === person);
  const { marks, unsettled } =
    own.length === 0 ? { marks: null, unsettled: [] } : settled(own, authority);
  const elsewhere = [
    ...new Set([
      ...unsettled,
      ...newestFirst
        .filter((set) => !own.includes(set))
        .flatMap((set) => set.fields)
        .filter((field) => marks?.fields.includes(field) !== true),
    ]),
  ].filter(clear);
  return { marks, elsewhere };
};

export interface UnsettledField {
  readonly field: string;
  /**
   * In code-point order.
   */
  readonly categories: readonly string[];
}

export interface UnsettledFieldsArgs {
  readonly sets: readonly (RecordedPersonalMarks | null)[];
  readonly authority: PersonalMarks | null;
}

export interface UnsettledFieldsFunction {
  (args: UnsettledFieldsArgs): readonly UnsettledField[];
}

/**
 * The fields the sets of a retired type mark in different categories, whomever they name, that
 * the set a walk last sealed every value under does not mark, and that a set may have written in
 * the clear: one that neither marks the field nor records `holds` without it, a set that marked
 * nothing included. A value of one still in the clear has no category every instance would seal it
 * under, so `retiredMarksOf` leaves it in the clear; a set that marks a field sealed it as it was
 * appended.
 */
export const unsettledFields: UnsettledFieldsFunction = ({ sets, authority }) => {
  const marking = sets.filter((set) => set !== null);
  const writesInTheClear = (field: string) =>
    sets.some(
      (set) =>
        set === null ||
        (!set.fields.includes(field) && (set.holds === undefined || set.holds.includes(field))),
    );
  return [...new Set(marking.flatMap((set) => set.fields))].flatMap((field) => {
    const markedBy = marking.filter((set) => set.fields.includes(field));
    const categories = [...new Set(markedBy.map((set) => fieldCategory(set, field)))].sort(
      codePointOrder,
    );
    if (categories.length < 2 || authority?.fields.includes(field) === true) return [];
    return writesInTheClear(field) ? [{ field, categories }] : [];
  });
};

export interface EventMarksOfArgs {
  readonly aggregates: AggregatesRuntime;
  readonly event: StoredEvent;
}

export interface EventMarksOfFunction {
  (args: EventMarksOfArgs): PersonalMarks | null;
}

/**
 * What an event's type marks of it: its schema's marks, or, for a retired type, what the sets the
 * store recorded for it mark of this event, of the state it carries for a retired process's
 * lifecycle event; `null` for one of an aggregate the runtime does not know, and for a lifecycle
 * event of a process it runs, which its state schema marks.
 */
export const eventMarksOf: EventMarksOfFunction = ({ aggregates, event }) => {
  if (isRetiredType(aggregates, event.aggregateType, event.type)) {
    return retiredMarksOf({
      sets: aggregates.storedMarks.of(event.aggregateType, event.type),
      authority: aggregates.storedMarks.authority(event.aggregateType, event.type),
      event: markedOf(event),
    }).marks;
  }
  return aggregates.byName[event.aggregateType]?.eventsByType[event.type]?.personal ?? null;
};

export interface CategoriesTodayOfArgs extends EventMarksOfArgs {
  // What the code marks of what the event carries, `null` where it marks nothing of it.
  readonly marks: PersonalMarks | null;
}

export interface CategoriesTodayOfFunction {
  (args: CategoriesTodayOfArgs): (field: string) => readonly string[];
}

/**
 * The category each field of the event is in today: the one the code marks it in or, for a field it
 * marks no more, every one a set the store recorded for its type did, since none tells which came
 * last. A retired type has no upcasts to tell a rename by, so a field also counts as each one that
 * no set marks beside it, whose former name it may be.
 */
export const categoriesTodayOf: CategoriesTodayOfFunction = ({ aggregates, event, marks }) => {
  const { aggregateType, type } = event;
  const retired = isRetiredType(aggregates, aggregateType, type);
  const sets = aggregates.storedMarks.of(aggregateType, type).filter((set) => set !== null);
  return (field) => {
    if (!retired && marks?.fields.includes(field) === true) return [fieldCategory(marks, field)];
    const marking = sets.filter((set) => set.fields.includes(field));
    const beside = new Set(marking.flatMap((set) => set.fields));
    return [
      ...new Set([
        ...marking.map((set) => fieldCategory(set, field)),
        ...(retired
          ? sets.flatMap((set) =>
              set.fields
                .filter((other) => !beside.has(other))
                .map((other) => fieldCategory(set, other)),
            )
          : []),
      ]),
    ];
  };
};

export interface MarkedOfFunction {
  (event: StoredEvent): StoredEvent;
}

// The event with what its marks mark as its payload: the state a process's lifecycle event
// carries, none for one that carries no state.
export const markedOf: MarkedOfFunction = (event) =>
  processOfStream(event.aggregateType) === null
    ? event
    : { ...event, payload: lifecycleStateOf(event.payload) ?? {} };
