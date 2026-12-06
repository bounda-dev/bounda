import type { StoredEvent } from "../../contracts/event.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { typeOfStored } from "../aggregate/lineage.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { contextOf } from "../aggregate/upcasting.ts";
import { isRecord } from "../shared/merge-fields.ts";

// An event stored in an older shape than its type's current one, and the upcasts between.
export interface OlderShape {
  // The shapes `payload`, read as the event's stored one, takes through its upcasts, the stored
  // one first and the current one last, with each field `nulled` names read as `null` in the
  // stored one; `null` when an upcast throws.
  shapesOf(payload: unknown, nulled?: ReadonlySet<string>): readonly unknown[] | null;
}

export interface OlderShapeOfArgs {
  readonly event: StoredEvent;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface OlderShapeOfFunction {
  (args: OlderShapeOfArgs): OlderShape | null;
}

type Upcast = (payload: unknown, context: UpcastContext) => unknown;

// The upcasts of an event of the app stored in an older shape than its type's current one, under
// any name of its lineage; `null` for any other.
export const olderShapeOf: OlderShapeOfFunction = ({ event, aggregates }) => {
  if (event.metadata.system) return null;
  const type = typeOfStored({ aggregates, aggregateType: event.aggregateType, type: event.type });
  const runtime = aggregates.byName[event.aggregateType]?.eventsByType[type];
  const from = event.metadata.schemaVersion;
  if (runtime === undefined || from >= runtime.schemaVersion) return null;
  const steps = runtime.upcasts.slice(from - 1);
  const context = contextOf(event);
  return {
    shapesOf: (payload, nulled = new Set()) => {
      let shape =
        isRecord(payload) && nulled.size > 0
          ? { ...payload, ...Object.fromEntries([...nulled].map((field) => [field, null])) }
          : payload;
      const shapes = [shape];
      try {
        for (const step of steps) {
          shape = (step as Upcast)(shape, context);
          shapes.push(shape);
        }
      } catch {
        return null;
      }
      return shapes;
    },
  };
};

export interface ShapeHoldingFunction {
  (shapes: readonly unknown[], field: string): number | null;
}

// The index of the latest of the shapes that holds `field`, `null` when none does: a field the
// current shape names is read there first, as an export gives it.
export const shapeHolding: ShapeHoldingFunction = (shapes, field) => {
  for (let index = shapes.length - 1; index >= 0; index -= 1) {
    const shape = shapes[index];
    if (isRecord(shape) && shape[field] !== undefined) return index;
  }
  return null;
};

export interface SourcesOfArgs {
  readonly shape: OlderShape;
  // The stored payload as the upcasts read it.
  readonly payload: Readonly<Record<string, unknown>>;
  // The stored fields that may give a value: those a redaction could seal.
  readonly candidates: readonly string[];
  // Those of them the store holds sealed, whose `null` the upcasts read as a forgetting leaves them.
  readonly sealed: ReadonlySet<string>;
  // Those of them the marks of now or a set the store recorded mark.
  readonly marked: ReadonlySet<string>;
  readonly at: number;
  readonly field: string;
}

export interface SourcesOfFunction {
  (args: SourcesOfArgs): Sources;
}

export interface Sources {
  readonly fields: readonly string[];
  // Whether the upcasts cannot read as `null` a sealed candidate while the field still holds a
  // value: it is never taken, since sealing it for good would leave the event unreadable. Any
  // other candidate they cannot read so, as an id they read as text, gives nothing.
  readonly unread: boolean;
  // Whether the field still holds a value once `fields` read as `null`: one the upcasts make
  // from nothing a redaction can seal, as a constant.
  readonly held: boolean;
}

const NO_SHAPE = Symbol("no shape");

const textOf = (value: unknown): string => JSON.stringify([value]);

const holds = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== NO_SHAPE;

// The stored fields whose value `field` of the shape at `at` takes, as a redaction of them leaves
// it for the upcasts: the fewest, of those that hold personal data before any other. One sealed or
// marked alone where it leaves the field nothing, so an equal value beside it, `billing` and
// `shipping`, stays; else those together; else, while the field still holds a value, any with them.
export const sourcesOf: SourcesOfFunction = ({
  shape,
  payload,
  candidates,
  sealed,
  marked,
  at,
  field,
}) => {
  const valueWith = (nulled: ReadonlySet<string>): unknown => {
    const shapes = shape.shapesOf(payload, nulled);
    if (shapes === null) return NO_SHAPE;
    const held = shapes[at];
    return isRecord(held) ? held[field] : undefined;
  };
  // Those that hold the value as it reads first, together, since either may stand in for the
  // other, `contact ?? email`, and taking one that only selects it instead, `channel === "email" ?
  // contact : undefined`, would leave the value where it is; then every one whose `null` changes
  // it, round after round, until it holds nothing they give it: what only selects is taken with
  // what it selects, never in its place.
  const together = (pool: readonly string[], from: readonly string[]): Sources => {
    const fields = new Set(from);
    let base = valueWith(fields);
    // Whether the upcasts cannot read as `null` together sealed fields that hold the value.
    let unreadTogether = false;
    const same = pool.filter(
      (candidate) => !fields.has(candidate) && textOf(payload[candidate]) === textOf(base),
    );
    if (holds(base) && same.length > 0) {
      const nulled = valueWith(new Set([...fields, ...same]));
      if (nulled === NO_SHAPE) {
        unreadTogether = same.some((candidate) => sealed.has(candidate));
      } else if (textOf(nulled) !== textOf(base)) {
        for (const candidate of same) fields.add(candidate);
        base = nulled;
      }
    }
    while (holds(base)) {
      let unread = unreadTogether;
      const changing = pool.filter((candidate) => {
        if (fields.has(candidate)) return false;
        const value = valueWith(new Set([...fields, candidate]));
        if (value !== NO_SHAPE) return textOf(value) !== textOf(base);
        unread ||= sealed.has(candidate);
        return false;
      });
      if (changing.length === 0) return { fields: [...fields], unread, held: true };
      for (const candidate of changing) fields.add(candidate);
      base = valueWith(fields);
    }
    // Each read as `null` alone, but not all of them together: sealing them would leave the event
    // unreadable.
    if (base === NO_SHAPE) return { fields: [...fields], unread: true, held: true };
    return { fields: [...fields], unread: false, held: false };
  };
  const personal = candidates.filter((candidate) => sealed.has(candidate) || marked.has(candidate));
  if (holds(valueWith(new Set()))) {
    const alone = personal.find((candidate) => {
      const value = valueWith(new Set([candidate]));
      return value !== NO_SHAPE && !holds(value);
    });
    if (alone !== undefined) return { fields: [alone], unread: false, held: false };
  }
  const theirs = together(personal, []);
  return theirs.held ? together(candidates, theirs.fields) : theirs;
};

export interface ChangedByArgs {
  readonly shape: OlderShape;
  // The stored payload as the upcasts read it.
  readonly payload: Readonly<Record<string, unknown>>;
  readonly at: number;
  readonly nulled: ReadonlySet<string>;
}

export interface ChangedByFunction {
  (args: ChangedByArgs): readonly string[];
}

// The fields of the shape at `at` whose value changes once `nulled` read as `null` in the stored
// one; none where the upcasts cannot read it either way.
export const changedBy: ChangedByFunction = ({ shape, payload, at, nulled }) => {
  const before = shape.shapesOf(payload)?.[at];
  const after = shape.shapesOf(payload, nulled)?.[at];
  if (!isRecord(before) || !isRecord(after)) return [];
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (field) => textOf(before[field]) !== textOf(after[field]),
  );
};
