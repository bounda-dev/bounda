import { z } from "zod";
import { isRecord } from "../shared/merge-fields.ts";
import { isSealed } from "./crypto.ts";

// Whether the schema, an object's, leaves the key out of what it parses.
const dropped = (schema: z.ZodObject, key: string): boolean => {
  const { catchall } = schema.def;
  return (
    !Object.hasOwn(schema.shape, key) &&
    (catchall === undefined || catchall._zod.def.type === "never")
  );
};

export interface DeclaredInFunction {
  (schema: z.ZodType | null, value: unknown, keeping?: readonly string[]): unknown;
}

// What the upcasts made of a payload without the fields its schema does not declare, but for those
// of `keeping`, as an event written today holds it: an upcast that copies a field to its new name
// leaves the old one, which no mark says is personal, so a forgetting would leave its value
// readable there.
export const declaredIn: DeclaredInFunction = (schema, value, keeping = []) =>
  schema instanceof z.ZodObject && isRecord(value)
    ? Object.fromEntries(
        Object.entries(value).filter(
          ([field]) => !dropped(schema, field) || keeping.includes(field),
        ),
      )
    : value;

// Those whose value is that of the schema they wrap.
const wrappedIn = (schema: z.ZodType): z.ZodType | null =>
  schema instanceof z.ZodOptional ||
  schema instanceof z.ZodExactOptional ||
  schema instanceof z.ZodNullable ||
  schema instanceof z.ZodDefault ||
  schema instanceof z.ZodPrefault ||
  schema instanceof z.ZodNonOptional ||
  schema instanceof z.ZodReadonly ||
  schema instanceof z.ZodCatch
    ? (schema.unwrap() as z.ZodType)
    : null;

const prunedValue = (schema: z.ZodType | undefined, value: unknown): unknown => {
  if (schema === undefined) return value;
  if (schema instanceof z.ZodObject && isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !dropped(schema, key))
        .map(([key, held]) => [key, prunedValue(schema.shape[key] as z.ZodType, held)]),
    );
  }
  if (schema instanceof z.ZodArray && Array.isArray(value)) {
    return value.map((item) => prunedValue(schema.element as z.ZodType, item));
  }
  const wrapped = wrappedIn(schema);
  return wrapped === null ? value : prunedValue(wrapped, value);
};

export interface PrunedInFunction {
  (schema: z.ZodType | null, payload: Readonly<Record<string, unknown>>): Record<string, unknown>;
}

// The payload about to be written without what the objects and lists it holds in the clear have
// that its schema does not declare either. What any other type holds, as a union or a record, is left.
export const prunedIn: PrunedInFunction = (schema, payload) =>
  Object.fromEntries(
    Object.entries(payload).map(([field, value]) => [
      field,
      schema instanceof z.ZodObject && !isSealed(value)
        ? prunedValue(schema.shape[field] as z.ZodType | undefined, value)
        : value,
    ]),
  );
