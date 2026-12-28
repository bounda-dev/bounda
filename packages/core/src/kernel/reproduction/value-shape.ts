import { z } from "zod";
import { isRecord } from "../shared/merge-fields.ts";

/**
 * What the schema of a personal value says is code, and no one's data.
 */
export interface ValueShape {
  isField(key: string): boolean;
  /**
   * The closed list a text there is one of, as an enum's; `null` where any other may be.
   */
  readonly list: readonly string[] | null;
  /**
   * The shape of what an object holds under `key`.
   */
  at(key: string): ValueShape;
  /**
   * The shape of what a list holds at `index`.
   */
  item(index: number): ValueShape;
}

type Node = Readonly<Record<string, unknown>>;

const NO_SHAPE: ValueShape = {
  isField: () => false,
  list: null,
  at: () => NO_SHAPE,
  item: () => NO_SHAPE,
};

const isText = (value: unknown): value is string => typeof value === "string";

const listIn = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : []);

// The branches of a schema, each a schema of one form.
const branchesOf = (root: Node, schemas: readonly unknown[]): readonly Node[] => {
  const branches = new Set<Node>();
  const visit = (schema: unknown): void => {
    if (!isRecord(schema) || branches.has(schema)) return;
    branches.add(schema);
    for (const key of ["anyOf", "oneOf", "allOf"]) listIn(schema[key]).forEach(visit);
    if (schema.$ref === "#") visit(root);
    else if (isText(schema.$ref) && isRecord(root.$defs)) {
      visit(root.$defs[schema.$ref.replace("#/$defs/", "")]);
    }
  };
  schemas.forEach(visit);
  return [...branches];
};

// What a branch says a text is one of; `null` for any text, and none when it takes no text.
const textsOf = (branch: Node): readonly string[] | null => {
  if (isText(branch.const)) return [branch.const];
  if (Array.isArray(branch.enum)) return branch.enum.filter(isText);
  return branch.type === "string" ? null : [];
};

const listOf = (branches: readonly Node[], isRequired: boolean): readonly string[] | null => {
  const texts = branches.map(textsOf);
  const list = [...new Set(texts.flatMap((each) => each ?? []))];
  // One of a list of one can only be given itself, which tells nothing where nothing else can be.
  const isCode = isRequired && branches.length === 1;
  return texts.includes(null) || (list.length < 2 && !isCode) || list.length === 0 ? null : list;
};

const schemasAt = (
  { properties, patternProperties, additionalProperties }: Node,
  key: string,
): readonly unknown[] =>
  isRecord(properties) && Object.hasOwn(properties, key)
    ? [properties[key]]
    : [
        additionalProperties,
        ...(isRecord(patternProperties) ? Object.values(patternProperties) : []),
      ];

const shapeOf = (root: Node, schemas: readonly unknown[], isRequired = false): ValueShape => {
  const branches = branchesOf(root, schemas);
  const fields = new Set(
    branches.flatMap(({ properties, propertyNames }) => [
      ...(isRecord(properties) ? Object.keys(properties) : []),
      ...(isRecord(propertyNames) ? listIn(propertyNames.enum).filter(isText) : []),
    ]),
  );
  const within = new Map<string, ValueShape>();
  const items = new Map<number, ValueShape>();
  return {
    isField: (key) => fields.has(key),
    list: listOf(branches, isRequired),
    at: (key) => {
      const known = within.get(key);
      if (known !== undefined) return known;
      const objects = branches.filter(({ properties }) => isRecord(properties));
      const shape = shapeOf(
        root,
        branches.flatMap((branch) => schemasAt(branch, key)),
        objects.length > 0 && objects.every(({ required }) => listIn(required).includes(key)),
      );
      // The keys of a map are as many as its entries, and all share one shape.
      if (fields.has(key)) within.set(key, shape);
      return shape;
    },
    item: (index) => {
      const known = items.get(index);
      if (known !== undefined) return known;
      const shape = shapeOf(
        root,
        branches.map(({ items, prefixItems }) => listIn(prefixItems)[index] ?? items),
      );
      items.set(index, shape);
      return shape;
    },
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
  let shape = NO_SHAPE;
  try {
    const root: Node = z.toJSONSchema(schema, { io: "input", unrepresentable: "any" });
    shape = shapeOf(root, [root]);
  } catch {
    // A schema with no JSON form tells nothing.
  }
  shapes.set(schema, shape);
  return shape;
};
