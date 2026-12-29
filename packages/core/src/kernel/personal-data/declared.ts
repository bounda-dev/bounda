import { z } from "zod";
import { isRecord } from "../shared/merge-fields.ts";

export interface DeclaredInFunction {
  (schema: z.ZodType | null, value: unknown): unknown;
}

// Those whose value is that of the schema they wrap.
const wrappedIn = (schema: z.ZodType): z.ZodType | null =>
  schema instanceof z.ZodOptional ||
  schema instanceof z.ZodNullable ||
  schema instanceof z.ZodDefault ||
  schema instanceof z.ZodPrefault ||
  schema instanceof z.ZodNonOptional ||
  schema instanceof z.ZodReadonly ||
  schema instanceof z.ZodCatch
    ? (schema.unwrap() as z.ZodType)
    : null;

// What the upcasts made of a payload without what its schema does not declare, in an object it holds
// too, as an event written today holds it: an upcast that copies a field to its new name leaves the
// old one, which no mark says is personal, so a forgetting would leave its value readable there.
// What a union, a record or a transform holds is left as it is.
export const declaredIn: DeclaredInFunction = (schema, value) => {
  if (schema === null) return value;
  if (schema instanceof z.ZodObject && isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([field]) => Object.hasOwn(schema.shape, field))
        .map(([field, held]) => [field, declaredIn(schema.shape[field] as z.ZodType, held)]),
    );
  }
  if (schema instanceof z.ZodArray && Array.isArray(value)) {
    return value.map((item) => declaredIn(schema.element as z.ZodType, item));
  }
  const wrapped = wrappedIn(schema);
  return wrapped === null ? value : declaredIn(wrapped, value);
};
