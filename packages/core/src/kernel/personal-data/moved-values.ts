import { sameValueText } from "../shared/value-search.ts";
import { createHeldValues } from "./held-values.ts";

// A value read of a field that moved, which its own category no longer tells: what it was ever
// sealed in, and the category its field is in today, more than one in all.
export interface MovedValue {
  readonly value: unknown;
  readonly sealedIn: readonly string[];
}

export interface MovedAmongFunction {
  (fields: unknown, categoriesOf: (field: string) => readonly string[]): readonly MovedValue[];
}

export const movedAmong: MovedAmongFunction = (fields, categoriesOf) =>
  Object.entries(fields ?? {}).flatMap(([field, value]) => {
    if (value === undefined || value === null) return [];
    const sealedIn = [...new Set(categoriesOf(field))];
    return sealedIn.length > 1 ? [{ value, sealedIn }] : [];
  });

export interface SealedInOfFunction {
  (moved: readonly MovedValue[], person: string, value: unknown): readonly string[];
}

// What a value about to be sealed was sealed in before, where it is, or has in it, one just read
// that moved: a handler that writes it again seals it in the category of the field it writes, and
// what it read may be gone by the time an export asks.
export const sealedInOf: SealedInOfFunction = (moved, person, value) =>
  moved.flatMap((one) => {
    if (sameValueText(one.value) === sameValueText(value)) return one.sealedIn;
    const held = createHeldValues(person);
    held.add([one.value]);
    return held.quotedBy(value) ? one.sealedIn : [];
  });
