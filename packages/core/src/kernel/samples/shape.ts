export interface ShapeOfFunction {
  (value: unknown): string;
}

/**
 * What a value looks like, apart from what it says: its keys, the JSON type of each leaf, null
 * against present, and an empty array against a filled one, recursively. Two values of the same
 * shape exercise the same paths through an upcaster and a schema.
 */
export const shapeOf: ShapeOfFunction = (value) => {
  if (value === null) return "null";
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    const items = new Set(value.map(shapeOf));
    return `[${[...items].sort().join("|")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${shapeOf(Reflect.get(value, key))}`);
    return `{${entries.join(",")}}`;
  }
  return typeof value;
};
