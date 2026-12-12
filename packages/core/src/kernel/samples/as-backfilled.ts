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

// A record as the backfill leaves it under today's marks, though it has not reached it yet, in the
// shape it is stored in: each value the backfill seals, in place by its name or in the current
// shape through the field the stored one feeds, read as `null`, and whom the marks name in either
// shape. A field the upcasts read in none of the ways `fedBy` tries counts as feeding one marked.
export const asBackfilled: AsBackfilledFunction = ({ held, marks, shape, personIn }) => {
  if (marks === null || !isRecord(held)) return { held, persons: [] };
  // As the upcasts read it where no key opens it.
  const read = Object.fromEntries(
    Object.entries(held).map(([field, value]) => [field, isSealed(value) ? null : value]),
  );
  const current = shape?.shapesOf(read)?.at(-1);
  const sealing = (field: string): boolean => {
    if (marks.fields.includes(field)) return true;
    if (shape === null || !isRecord(current)) return false;
    const fed = fedBy({ shape, payload: read, at: 0, field });
    return fed === null ? marks.fields.length > 0 : fed.some((to) => marks.fields.includes(to));
  };
  const cleared = Object.keys(read).filter(
    (field) => read[field] !== null && read[field] !== undefined && sealing(field),
  );
  // Sealed values unopened where the upcasts cannot read them `null`: the person field is never
  // sealed, so they still bring it to the current shape.
  const naming = isRecord(current) ? current : shape?.shapesOf(held)?.at(-1);
  const named = [personIn(read, marks), isRecord(naming) ? personIn(naming, marks) : null];
  return {
    held: { ...held, ...Object.fromEntries(cleared.map((field) => [field, null])) },
    persons: named.filter((person) => person !== null),
  };
};
