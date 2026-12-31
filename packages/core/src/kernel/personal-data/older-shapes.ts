import { z } from "zod";
import type { StoredEvent } from "../../contracts/event.ts";
import type { UpcastContext } from "../../modules/upcast.ts";
import { contextOf } from "../aggregate/as-stored.ts";
import { probedFrom, probeValue, probing } from "../aggregate/null-reads.ts";
import type { AggregatesRuntime } from "../aggregate/runtime.ts";
import { shapeRuntimeOf } from "../aggregate/stored-types.ts";
import { isRecord } from "../shared/merge-fields.ts";
import { sameValueText } from "../shared/value-search.ts";
import type { EnvelopedField, Envelopes, FedEnvelopes } from "./event-store.ts";

// An event stored in an older shape than its type's current one, or a lifecycle event than its
// process's state's, and the upcasts between: over its payload, or the state it carries.
export interface OlderShape {
  // The shapes `payload`, read as the event's stored one, takes through its upcasts, the stored
  // one first and the current one last, with each field `nulled` names read as `null` in the
  // stored one; `null` when an upcast throws.
  shapesOf(
    payload: Readonly<Record<string, unknown>>,
    nulled?: ReadonlySet<string>,
  ): readonly unknown[] | null;
  // The current shape `shape`, read as the one at `at` of those, takes through the upcasts after
  // it; `null` when an upcast throws.
  currentFrom(at: number, shape: unknown): unknown;
}

export interface OlderShapeOfArgs {
  readonly event: StoredEvent;
  readonly aggregates: Pick<AggregatesRuntime, "byName">;
}

export interface OlderShapeOfFunction {
  (args: OlderShapeOfArgs): OlderShape | null;
}

export interface OlderShapeThroughFunction {
  <Context>(
    steps: readonly ((payload: never, context: Context) => unknown)[],
    context: Context,
  ): OlderShape;
}

// The shapes a payload takes through `steps`, the upcasts after the version it was stored in, each
// given `context`: an event's, or a scheduled command's.
export const olderShapeThrough: OlderShapeThroughFunction = <Context>(
  steps: readonly ((payload: never, context: Context) => unknown)[],
  context: Context,
): OlderShape => {
  const through = (first: unknown, taken: typeof steps): unknown[] | null => {
    let shape = first;
    const shapes = [shape];
    try {
      for (const step of taken) {
        shape = (step as (payload: unknown, context: Context) => unknown)(shape, context);
        shapes.push(shape);
      }
    } catch {
      return null;
    }
    return shapes;
  };
  return {
    shapesOf: (payload, nulled = new Set()) =>
      through(
        { ...payload, ...Object.fromEntries([...nulled].map((field) => [field, null])) },
        steps,
      ),
    currentFrom: (at, shape) => {
      const shapes = through(shape, steps.slice(at));
      return shapes === null ? null : shapes.at(-1);
    },
  };
};

// The upcasts of an event of the app stored in an older shape than its type's current one, under
// any name of its lineage, or of a lifecycle event stored in an older shape than its process's
// state's; `null` for any other.
export const olderShapeOf: OlderShapeOfFunction = ({ event, aggregates }) => {
  const runtime = shapeRuntimeOf({ aggregates, event });
  const from = event.metadata.schemaVersion;
  if (runtime === null || from >= runtime.schemaVersion) return null;
  return olderShapeThrough<UpcastContext>(runtime.upcasts.slice(from - 1), contextOf(event));
};

export interface ShapeHoldingFunction {
  (shapes: readonly unknown[], field: string): number | null;
}

// The index of the latest of the shapes that holds `field`, `null` when none does: a field the
// current shape names is read there first, as an export gives it.
export const shapeHolding: ShapeHoldingFunction = (shapes, field) => {
  const index = shapes.findLastIndex((shape) => isRecord(shape) && shape[field] !== undefined);
  return index < 0 ? null : index;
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
  // Those of `fields` whose `null` moves a value into another field of the shape: they tell where
  // the value goes, not what it is, and are taken only where nothing else empties it.
  readonly selectors: readonly string[];
  // Whether the upcasts cannot read as `null` a sealed candidate that holds the value, or sealed
  // candidates that hold it together: it is never taken, since sealing it for good would leave the
  // event unreadable, and a guard taken in its place would leave the value readable where it is
  // stored. Any other candidate they cannot read so, as an id they read as text, gives nothing.
  readonly unread: boolean;
  // Whether candidates that do not hold the value move the field together, as both of
  // `consent ? TABLE[code] : null` do: each may only guard what another gives, so none is taken.
  readonly unsure: boolean;
  // Whether the field still holds a value once `fields` read as `null`: one the upcasts make
  // from nothing a redaction can seal, as a constant.
  readonly held: boolean;
}

const NO_SHAPE = Symbol("no shape");

const textOf = (value: unknown): string => JSON.stringify([value]);

const holds = (value: unknown): boolean =>
  value !== null && value !== undefined && value !== NO_SHAPE;

const LETTERS_AND_DIGITS = [
  ["0", "9"],
  ["a", "z"],
  ["A", "Z"],
] as const;

const nextOf = (char: string): string => {
  for (const [first, last] of LETTERS_AND_DIGITS) {
    if (char >= first && char <= last) {
      return char === last ? first : String.fromCharCode(char.charCodeAt(0) + 1);
    }
  }
  return char;
};

const isLetterOrDigit = (char: string): boolean => nextOf(char) !== char;

interface Change {
  readonly text: (chars: readonly string[]) => readonly string[];
  readonly number: number;
  // What a text with no letter or digit grows by.
  readonly grown: string;
}

// Two ways to change a value in kind, each to another value than the other gives: every letter and
// digit moved on, which no part the upcasts take escapes, the last by two; and the last alone, by
// one, which keeps the form of one they parse, a date or a number.
const CHANGES: readonly [Change, Change] = [
  {
    text: (chars) => {
      const last = chars.findLastIndex(isLetterOrDigit);
      return chars.map((char, at) => (at === last ? nextOf(nextOf(char)) : nextOf(char)));
    },
    number: 2,
    grown: "x",
  },
  {
    text: (chars) => {
      const last = chars.findLastIndex(isLetterOrDigit);
      return chars.map((char, at) => (at === last ? nextOf(char) : char));
    },
    number: 1,
    grown: "y",
  },
];

const changed = (value: unknown, change: Change): unknown => {
  if (typeof value === "string") {
    const text = change.text([...value]).join("");
    return text === value ? `${value}${change.grown}` : text;
  }
  if (typeof value === "number") return value + change.number;
  if (typeof value === "boolean") return !value;
  if (Array.isArray(value)) return value.map((item) => changed(item, change));
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([field, held]) => [field, changed(held, change)]),
  );
};

// Whether the text `after` is the text `before` with `held` in it once as `other` in its place.
const asItIs = (before: string, held: unknown, other: unknown, after: string): boolean => {
  const from = JSON.stringify(held);
  const to = JSON.stringify(other);
  for (let at = before.indexOf(from); at >= 0; at = before.indexOf(from, at + 1)) {
    if (`${before.slice(0, at)}${to}${before.slice(at + from.length)}` === after) return true;
  }
  return false;
};

export interface DifferingFunction {
  (before: Readonly<Record<string, unknown>>, after: Readonly<Record<string, unknown>>): string[];
}

// The fields whose value differs between two readings of a shape. A field one holds as `null` and
// the other lacks differs too, though `textOf` reads both alike.
export const differing: DifferingFunction = (before, after) =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter(
    (field) =>
      (before[field] === undefined) !== (after[field] === undefined) ||
      textOf(before[field]) !== textOf(after[field]),
  );

// The stored fields whose value `field` of the shape at `at` takes, as a redaction of them leaves
// it for the upcasts: the fewest, those that hold personal data before any other. One that holds
// the value, as it is or as the upcasts make it over, is taken, never one that only guards it,
// `consent ? email : null`, `consent ? name : "anonymous"`, sealed, marked or in the clear: sealed
// for good in its place, the value would stay readable where it is stored. One that does not hold
// it is taken only where nothing else moves the field, so that it gives the field its value,
// `x > 5 ? "high" : "low"`, `TABLE[code]`, and one of `selectors` only where nothing else empties
// it. Once one that holds it is taken, a guard never is, though what is left still reads as a
// value, `null null` of `` consent ? `${first} ${last}` : null ``. Past those that hold personal
// data, one held in the clear is taken only as a whole value the field falls back to,
// `value ?? previous`, never as a part of one, `${title} ${name}`.
export const sourcesOf: SourcesOfFunction = ({
  shape,
  payload,
  candidates,
  sealed,
  marked,
  at,
  field,
}) => {
  const shapeWith = (nulled: ReadonlySet<string>, read = payload): unknown => {
    const shapes = shape.shapesOf(read, nulled);
    return shapes === null ? NO_SHAPE : shapes[at];
  };
  const valueWith = (nulled: ReadonlySet<string>, read = payload): unknown => {
    const held = shapeWith(nulled, read);
    if (held === NO_SHAPE) return NO_SHAPE;
    return isRecord(held) ? held[field] : undefined;
  };
  // Whether its `null`, beside those taken, moves a value into another field of the shape, as
  // `kind === "home" ? { address: value } : { phone: value }` does.
  const selects = (taken: ReadonlySet<string>, candidate: string): boolean => {
    const before = shapeWith(taken);
    const after = shapeWith(new Set([...taken, candidate]));
    return (
      isRecord(before) &&
      isRecord(after) &&
      differing(before, after).some((other) => other !== field && holds(after[other]))
    );
  };
  const tried = (taken: ReadonlySet<string>, candidate: string, change: Change) => {
    const other = changed(payload[candidate], change);
    return { other, value: valueWith(taken, { ...payload, [candidate]: other }) };
  };
  // Whether the candidate holds the value, beside those taken, rather than guards it: two other
  // values of its kind give the field two other values, where a guard sends both to the branch it
  // does not take, empty or another value. One with a single other value, a boolean, holds it where
  // the field holds it as it is, or, `solely`, where nothing else holds the value and its other
  // value gives the field another, `smoker ? "high" : "low"`.
  const carries = (
    taken: ReadonlySet<string>,
    candidate: string,
    base: unknown,
    solely: boolean,
  ): boolean => {
    const [first, second] = [
      tried(taken, candidate, CHANGES[0]),
      tried(taken, candidate, CHANGES[1]),
    ];
    const changes = [first, second].some(
      ({ value }) => holds(value) && textOf(value) !== textOf(base),
    );
    if (!changes) return false;
    if (textOf(first.other) !== textOf(second.other)) {
      return textOf(first.value) !== textOf(second.value);
    }
    return solely || asItIs(textOf(base), payload[candidate], first.other, textOf(first.value));
  };
  const reach = (pool: readonly string[], from?: Sources): Sources => {
    const fields = new Set(from?.fields);
    const selectors = new Set(from?.selectors);
    // Past what those that hold personal data give: a value in the clear is taken whole or not at
    // all.
    const whole = fields.size > 0;
    // Whether one that holds the value is taken: what is left in the field is what the others add,
    // and only one that carries it more is taken.
    let carried = whole;
    let unsure = from?.unsure === true;
    const reached = (unread: boolean, held: boolean): Sources => ({
      fields: [...fields],
      selectors: [...selectors],
      unread,
      unsure,
      held,
    });
    let base = valueWith(fields);
    // Whether the upcasts cannot read as `null` a sealed field that holds the value, or, together,
    // sealed fields that hold it, which may stand in for each other, `contact ?? email`.
    let unread = from?.unread === true;
    if (holds(base)) {
      const same = pool.filter(
        (candidate) => !fields.has(candidate) && textOf(payload[candidate]) === textOf(base),
      );
      // Alone, so an equal value beside it, `billing` and `shipping`, stays.
      const alone = same.filter((candidate) => {
        const value = valueWith(new Set([...fields, candidate]));
        return value !== NO_SHAPE && !holds(value) && !selects(fields, candidate);
      });
      const taken = alone.find((candidate) => carries(fields, candidate, base, false));
      if (taken !== undefined) {
        fields.add(taken);
        return reached(false, false);
      }
      // One alone that does not hold the value is weighed below, against every candidate.
      if (alone.length === 0) {
        const nulled = valueWith(new Set([...fields, ...same]));
        if (nulled === NO_SHAPE) {
          unread ||= same.some((candidate) => sealed.has(candidate));
        } else if (textOf(nulled) !== textOf(base)) {
          for (const candidate of same) fields.add(candidate);
          carried = true;
          base = nulled;
        }
      }
    }
    while (holds(base)) {
      // Weighed against every candidate, not only those of the pool: one the pool lacks may hold
      // what one of it only guards.
      const unreadable: string[] = [];
      const changing = candidates.filter((candidate) => {
        const value = valueWith(new Set([...fields, candidate]));
        if (value !== NO_SHAPE) return textOf(value) !== textOf(base);
        unreadable.push(candidate);
        return false;
      });
      const sourcing = changing.filter((candidate) => !selects(fields, candidate));
      const solely =
        !carried &&
        ![...sourcing, ...unreadable].some((candidate) => carries(fields, candidate, base, false));
      const holding = (candidate: string) => carries(fields, candidate, base, solely);
      // Sealed, the upcasts cannot read its `null`: never taken, and, where it holds the value,
      // nothing else can stand in for it.
      unread ||= unreadable.some((candidate) => sealed.has(candidate) && holding(candidate));
      if (changing.length === 0) return reached(unread, true);
      const carrying = sourcing.filter(holding);
      if (carried && carrying.length === 0) return reached(unread, true);
      let taken = carrying;
      if (taken.length === 0) {
        if (unreadable.some(holding)) return reached(unread, true);
        // One that does not hold the value gives the field its value only where nothing else moves
        // it, by its `null` or another value of it. Beside one that does not select, those that do
        // tell where the value goes, not what it is.
        const selecting =
          sourcing.length > 0 ? changing.filter((candidate) => !sourcing.includes(candidate)) : [];
        const moving = candidates.filter(
          (candidate) =>
            !fields.has(candidate) &&
            !selecting.includes(candidate) &&
            (changing.includes(candidate) ||
              CHANGES.some((change) => {
                const { value } = tried(fields, candidate, change);
                return value === NO_SHAPE || textOf(value) !== textOf(base);
              })),
        );
        if (moving.length > 1) {
          unsure = true;
          return reached(unread, true);
        }
        taken = moving;
      }
      const ours = taken.filter((candidate) => pool.includes(candidate));
      if (ours.length === 0) return reached(unread, true);
      if (whole && holds(valueWith(new Set([...fields, ...ours])))) return reached(unread, true);
      for (const candidate of ours) {
        fields.add(candidate);
        if (sourcing.length === 0) selectors.add(candidate);
      }
      carried ||= carrying.length > 0;
      base = valueWith(fields);
    }
    // Each read as `null` alone, but not all of them together: sealing them would leave the event
    // unreadable.
    if (base === NO_SHAPE) return reached(true, true);
    return reached(unread, false);
  };
  const theirs = reach(
    candidates.filter((candidate) => sealed.has(candidate) || marked.has(candidate)),
  );
  return theirs.held ? reach(candidates, theirs) : theirs;
};

export interface FedByArgs {
  readonly shape: OlderShape;
  // The stored payload as the upcasts read it.
  readonly payload: Readonly<Record<string, unknown>>;
  readonly at: number;
  readonly field: string;
}

export interface FedByFunction {
  (args: FedByArgs): readonly string[] | null;
}

// The fields of the current shape whose value `field` of the shape at `at` gives: those that change
// once it reads otherwise, `null` or another value of its kind. `null` where the upcasts after it
// read none of those.
export const fedBy: FedByFunction = ({ shape, payload, at, field }) => {
  const shapes = shape.shapesOf(payload);
  const held = shapes?.[at];
  const current = shapes?.at(-1);
  if (!isRecord(held) || !isRecord(current)) return null;
  const fed = new Set<string>();
  let read = false;
  for (const other of [null, ...CHANGES.map((change) => changed(held[field], change))]) {
    const after = shape.currentFrom(at, { ...held, [field]: other });
    if (!isRecord(after)) continue;
    read = true;
    for (const name of differing(current, after)) fed.add(name);
  }
  return read ? [...fed] : null;
};

export interface FedFromArgs {
  readonly shape: OlderShape;
  // The stored payload as the upcasts read it.
  readonly payload: Readonly<Record<string, unknown>>;
  // The stored fields to tell of.
  readonly fields: readonly string[];
}

export interface FedFromFunction {
  (args: FedFromArgs): ReadonlyMap<string, readonly string[]>;
}

// By each field of the current shape, those of `fields` whose value gives it, as `fedBy` tells:
// every one of them where the upcasts cannot tell.
export const fedFrom: FedFromFunction = ({ shape, payload, fields }) => {
  const current = shape.shapesOf(payload)?.at(-1);
  const feeding = new Map<string, readonly string[]>();
  for (const from of fields) {
    const fed = fedBy({ shape, payload, at: 0, field: from });
    for (const field of fed ?? (isRecord(current) ? Object.keys(current) : [])) {
      feeding.set(field, [...(feeding.get(field) ?? []), from]);
    }
  }
  return feeding;
};

export interface NamesThroughArgs {
  readonly shape: OlderShape;
  // The stored payload as the upcasts read it.
  readonly payload: Readonly<Record<string, unknown>>;
  readonly stored: string;
  // The field of the current shape its value gives.
  readonly field: string;
}

export interface NamesThroughFunction {
  (args: NamesThroughArgs): readonly string[] | null;
}

// The names the value stored in `stored` has in each shape up to the current one's `field`. `null`
// where the upcasts do not tell, or one of those names was another value's before it was this one's.
export const namesThrough: NamesThroughFunction = ({ shape, payload, stored, field }) => {
  const shapes = shape.shapesOf(payload);
  if (shapes === null) return null;
  const last = shapes.length - 1;
  const given = shapes.map((_, at) =>
    at === 0 ? [stored] : changedBy({ shape, payload, at, nulled: new Set([stored]) }),
  );
  const names = given.map((all, at) =>
    at === last
      ? field
      : all.find((name) => fedBy({ shape, payload, at, field: name })?.includes(field)),
  );
  const told = names.every(
    (name, at) =>
      name !== undefined &&
      shapes
        .slice(0, at)
        .every(
          (held, earlier) => !isRecord(held) || !(name in held) || given[earlier]?.includes(name),
        ),
  );
  return told ? (names as string[]).filter((name, at) => name !== names[at - 1]) : null;
};

export interface CopiedFromFunction {
  (
    value: unknown,
    fields: readonly string[],
    payload: Readonly<Record<string, unknown>>,
  ): readonly string[];
}

// Of the stored `fields` that give `value`, those it is a copy of, as the rest only tell whether it
// is there: all of them when it copies none.
export const copiedFrom: CopiedFromFunction = (value, fields, payload) => {
  const text = sameValueText(value);
  const copied = fields.filter((field) => sameValueText(payload[field]) === text);
  return copied.length > 0 ? copied : fields;
};

export interface NamesInTheClearArgs {
  readonly shape: OlderShape;
  // What holds it as stored, and in the current shape.
  readonly held: Readonly<Record<string, unknown>>;
  readonly current: unknown;
  readonly field: string;
}

export interface NamesInTheClearFunction {
  (args: NamesInTheClearArgs): readonly (readonly string[] | null)[];
}

// The names each value the field of the current shape is made of went by, `null` where the upcasts
// do not tell.
export const namesInTheClear: NamesInTheClearFunction = ({ shape, held, current, field }) => {
  const fields = Object.keys(held).filter(
    (name) => held[name] !== undefined && held[name] !== null,
  );
  const feeds = fedFrom({ shape, payload: held, fields }).get(field) ?? [];
  return copiedFrom(isRecord(current) ? current[field] : undefined, feeds, held).map((stored) =>
    namesThrough({ shape, payload: held, stored, field }),
  );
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
// one, those that appear or go included; none where the upcasts cannot read it either way.
export const changedBy: ChangedByFunction = ({ shape, payload, at, nulled }) => {
  const before = shape.shapesOf(payload)?.[at];
  const after = shape.shapesOf(payload, nulled)?.[at];
  if (!isRecord(before) || !isRecord(after)) return [];
  return differing(before, after);
};

export interface RedactedFeedsArgs {
  // What the upcasts make of a payload of the event as stored; may throw.
  readonly upcast: (payload: Readonly<Record<string, unknown>>) => unknown;
  // The stored payload as the upcasts read it: each field a redaction sealed for good `null`.
  readonly payload: Readonly<Record<string, unknown>>;
  // What the upcasts make of `payload`.
  readonly current: unknown;
  // The stored fields a redaction sealed for good.
  readonly redacted: readonly string[];
  // The fields the current shape marks: no other is ever fed.
  readonly marked: readonly string[];
}

export interface RedactedFeeds {
  readonly fields: readonly string[];
  // Whether the upcasts did not tell them: then they are every marked field left `null`, which
  // may be more than the redaction reached, never fewer.
  readonly guessed: boolean;
}

export interface RedactedFeedsFunction {
  (args: RedactedFeedsArgs): RedactedFeeds;
}

// Values a redacted field may have held before: text, and one that takes any read, call or
// conversion, as a contact the upcasts read an address of.
const HELD_BEFORE: readonly ((field: string) => unknown)[] = [() => "redacted", probeValue];

// The fields the current shape marks that the redacted fields of an event stored in an older shape
// give: those that change once those read a value again in place of `null`, or that hold it.
export const redactedFeeds: RedactedFeedsFunction = ({
  upcast,
  payload,
  current,
  redacted,
  marked,
}) => {
  if (!isRecord(current)) return { fields: [], guessed: false };
  const fed = new Set<string>();
  for (const held of HELD_BEFORE) {
    let shape: unknown;
    try {
      shape = probing(() =>
        upcast({
          ...payload,
          ...Object.fromEntries(redacted.map((field) => [field, held(field)])),
        }),
      );
    } catch {
      continue;
    }
    if (!isRecord(shape)) continue;
    for (const field of differing(current, shape)) fed.add(field);
    // Only the redacted fields hold a probe.
    for (const [field, value] of Object.entries(shape)) {
      if (probedFrom(value) !== null) fed.add(field);
    }
  }
  const fields = [...fed].filter((field) => marked.includes(field));
  if (fields.length > 0) return { fields, guessed: false };
  return { fields: marked.filter((field) => current[field] === null), guessed: true };
};

export interface UndeclaredInFunction {
  (schema: z.ZodType | null, payload: Readonly<Record<string, unknown>>): readonly string[];
}

// The keys of the current shape the schema does not declare; none unless it is an object's.
export const undeclaredIn: UndeclaredInFunction = (schema, payload) =>
  Object.keys(payload).filter(
    (field) => schema instanceof z.ZodObject && !Object.hasOwn(schema.shape, field),
  );

// Whether the upcasts read another value in the field's place, and so tell what it gives: nothing,
// where none of the fields asked of changes.
const readsOtherwise = (
  { upcast, payload }: Pick<RedactedFeedsArgs, "upcast" | "payload">,
  field: string,
): boolean =>
  HELD_BEFORE.some((held) => {
    try {
      return isRecord(probing(() => upcast({ ...payload, [field]: held(field) })));
    } catch {
      return false;
    }
  });

export interface FedEnvelopesArgs extends Omit<RedactedFeedsArgs, "redacted" | "marked"> {
  // By the stored field that holds each.
  readonly envelopes: Envelopes;
  // The fields of the current shape an envelope may stand for: those it marks, and those its schema
  // does not declare, which the walk writes sealed too.
  readonly personal: readonly string[];
}

export interface FedEnvelopesFunction {
  (args: FedEnvelopesArgs): FedEnvelopes;
}

// The envelopes of an event stored in an older shape, by the fields of the current one. A personal
// field takes the envelope of a stored field whose value gives it, as `redactedFeeds` tells it, so
// that one that reads `null` gives it too: its own name's if that gives it, or else the first's.
// Every envelope keeps its stored name where no value gives that field.
export const fedEnvelopes: FedEnvelopesFunction = ({ envelopes, personal, ...args }) => {
  const held = Object.entries(envelopes);
  const fed = new Map<string, EnvelopedField>();
  const giving = new Map<string, string[]>();
  const untold: EnvelopedField[] = [];
  for (const [field, enveloped] of held) {
    const { fields, guessed } = redactedFeeds({ ...args, marked: personal, redacted: [field] });
    if (guessed) {
      if (!readsOtherwise(args, field)) untold.push(enveloped);
      continue;
    }
    for (const given of fields) {
      if (!fed.has(given) || given === field) fed.set(given, enveloped);
      giving.set(given, [...(giving.get(given) ?? []), field]);
    }
  }
  for (const [field, enveloped] of held) if (!fed.has(field)) fed.set(field, enveloped);
  const enveloping = (fields: readonly string[]) =>
    fields.map((field) => envelopes[field] as EnvelopedField);
  const shared = [...giving]
    .map(([given, fields]) => [given, enveloping(fields)] as const)
    .filter(([, all]) => new Set(all.map(({ person }) => person)).size > 1);
  const { payload, current } = args;
  const givers = [...giving].map(
    ([given, fields]) =>
      [
        given,
        enveloping(copiedFrom(isRecord(current) ? current[given] : undefined, fields, payload)),
      ] as const,
  );
  return {
    envelopes: Object.fromEntries(fed),
    givers: Object.fromEntries(givers),
    shared: Object.fromEntries(shared),
    untold,
  };
};
