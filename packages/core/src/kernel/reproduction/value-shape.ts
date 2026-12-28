import { z } from "zod";
import { isRecord } from "../shared/merge-fields.ts";

/**
 * What the schema of a personal value says is code, and no one's data.
 */
export interface ValueShape {
  isField(key: string): boolean;
  /**
   * The closed list `value` is one of, as an enum's; `null` when it is of none.
   */
  listOf(value: string): readonly string[] | null;
}

const NO_SHAPE: ValueShape = { isField: () => false, listOf: () => null };

const isText = (value: unknown): value is string => typeof value === "string";

// Every field a schema names, however deep, and every closed list of texts in it.
const gather = (schema: unknown, fields: Set<string>, lists: (readonly string[])[]): void => {
  if (Array.isArray(schema)) {
    const constants = schema.map((item) => (isRecord(item) ? item.const : undefined));
    if (constants.length > 0 && constants.every(isText)) lists.push(constants);
    for (const item of schema) gather(item, fields, lists);
    return;
  }
  if (!isRecord(schema)) return;
  if (isRecord(schema.properties)) {
    for (const name of Object.keys(schema.properties)) fields.add(name);
  }
  if (Array.isArray(schema.enum)) lists.push(schema.enum.filter(isText));
  if (isText(schema.const)) lists.push([schema.const]);
  if (isRecord(schema.propertyNames) && Array.isArray(schema.propertyNames.enum)) {
    for (const name of schema.propertyNames.enum.filter(isText)) fields.add(name);
  }
  for (const item of Object.values(schema)) gather(item, fields, lists);
};

const shapeOf = (schema: z.ZodType): ValueShape => {
  const fields = new Set<string>();
  const lists: (readonly string[])[] = [];
  try {
    gather(z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }), fields, lists);
  } catch {
    return NO_SHAPE;
  }
  return {
    isField: (key) => fields.has(key),
    // The longest, since the parts of a list are lists too.
    listOf: (value) =>
      lists
        .filter((list) => list.includes(value))
        .reduce<readonly string[] | null>(
          (longest, list) => (longest !== null && longest.length >= list.length ? longest : list),
          null,
        ),
  };
};

const shapes = new WeakMap<z.ZodType, ValueShape>();

export interface ValueShapeOfFunction {
  (schema: z.ZodType | null): ValueShape;
}

/**
 * The key of a map may be a person's own value, and only the schema tells it from a field's name:
 * without one, or for a name it no longer has, a key is taken for a value.
 */
export const valueShapeOf: ValueShapeOfFunction = (schema) => {
  if (schema === null) return NO_SHAPE;
  const known = shapes.get(schema);
  if (known !== undefined) return known;
  const shape = shapeOf(schema);
  shapes.set(schema, shape);
  return shape;
};
