/**
 * Where a field's values were before the database that accepted their field in a category sealed
 * them under a key of it: a copy restored from before that still holds them there.
 */
export interface KeyOrigin {
  /**
   * The category of the key they were taken to.
   */
  readonly category: string;
  /**
   * The id of the field, as `event:customer.Ordered:address`: names of the code, never a value.
   */
  readonly field: string;
  /**
   * The fingerprint of each key they were sealed under, however many moves ago, and `null` for those
   * stored before the code marked the field personal.
   */
  readonly from: readonly (string | null)[];
}

const isName = (value: unknown): value is string => typeof value === "string" && value !== "";

const isKeyOrigin = (value: unknown): value is KeyOrigin => {
  if (typeof value !== "object" || value === null) return false;
  const { category, field, from } = value as Readonly<Record<string, unknown>>;
  return (
    isName(category) &&
    isName(field) &&
    Array.isArray(from) &&
    from.length > 0 &&
    from.every((key) => key === null || isName(key))
  );
};

export interface KeyOriginsOfFunction {
  (value: unknown): readonly KeyOrigin[] | null;
}

/**
 * Where what keys sealed came from, as a store or a file holds it, `null` for anything else.
 */
export const keyOriginsOf: KeyOriginsOfFunction = (value) =>
  Array.isArray(value) && value.every(isKeyOrigin)
    ? value.map(({ category, field, from }) => ({ category, field, from: [...from] }))
    : null;
