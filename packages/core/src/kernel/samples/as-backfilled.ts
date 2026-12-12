import { isSealed } from "../personal-data/crypto.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { fedBy, type OlderShape } from "../personal-data/older-shapes.ts";
import { isRecord } from "../shared/merge-fields.ts";

export interface AsBackfilledArgs {
  // A record's payload, or a process's state, as stored.
  readonly held: unknown;
  readonly marks: PersonalMarks | null;
  // The upcasts after the shape it is stored in; `null` for one stored in its current shape.
  readonly shape: OlderShape | null;
  // Whom the marks name in a shape of it.
  readonly personIn: (
    fields: Readonly<Record<string, unknown>>,
    marks: PersonalMarks,
  ) => string | null;
}

export interface AsBackfilled {
  readonly held: unknown;
  readonly persons: readonly string[];
}

export interface AsBackfilledFunction {
  (args: AsBackfilledArgs): AsBackfilled;
}

interface Reading {
  readonly payload: Readonly<Record<string, unknown>>;
  readonly current: Readonly<Record<string, unknown>>;
}

// The first of `payloads` the upcasts bring to the current shape, with what they make of it.
const readingOf = (
  shape: OlderShape,
  payloads: readonly Readonly<Record<string, unknown>>[],
): Reading | null => {
  for (const payload of payloads) {
    const current = shape.shapesOf(payload)?.at(-1);
    if (isRecord(current)) return { payload, current };
  }
  return null;
};

// A record as the backfill leaves it under today's marks, though it has not reached it yet, in the
// shape it is stored in: each value the backfill seals, in place by its name or in the current
// shape through the field the stored one feeds, read as `null`, and whom the marks name in either
// shape. Where the upcasts cannot tell what a field feeds, it counts as feeding one marked: a field
// they read in none of the ways `fedBy` tries, and every field of a record they cannot bring to the
// current shape, but one that holds the id of a person the stored shape names, which the file
// stands in for.
export const asBackfilled: AsBackfilledFunction = ({ held, marks, shape, personIn }) => {
  if (marks === null || !isRecord(held)) return { held, persons: [] };
  // As the upcasts read it where no key opens it.
  const read = Object.fromEntries(
    Object.entries(held).map(([field, value]) => [field, isSealed(value) ? null : value]),
  );
  // Sealed values unopened where the upcasts cannot read them `null`.
  const reading = shape === null ? null : readingOf(shape, [read, held]);
  const doubted = marks.fields.length > 0;
  // Where nothing tells which field is personal, any may be, as a state's person is named by the
  // instance while one holds a value.
  const unread = shape !== null && reading === null && doubted;
  const stored = personIn(read, unread ? { ...marks, fields: Object.keys(read) } : marks);
  const sealing = (field: string): boolean => {
    if (marks.fields.includes(field)) return true;
    if (shape === null) return false;
    if (reading === null) {
      const value = read[field];
      const id = typeof value === "string" || typeof value === "number" ? String(value) : null;
      return unread && (id === null || id !== stored);
    }
    const fed = fedBy({ shape, payload: reading.payload, at: 0, field });
    return fed === null ? doubted : fed.some((to) => marks.fields.includes(to));
  };
  const cleared = Object.keys(read).filter(
    (field) => read[field] !== null && read[field] !== undefined && sealing(field),
  );
  const named = [stored, reading === null ? null : personIn(reading.current, marks)];
  return {
    held: { ...held, ...Object.fromEntries(cleared.map((field) => [field, null])) },
    persons: named.filter((person) => person !== null),
  };
};
