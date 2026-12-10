import { z } from "zod";
import { ConfigurationError } from "../../contracts/errors.ts";
import type { ProcessEntry } from "../../modules/process.ts";
import { type PersonalMarks, personalMarksOf } from "../personal-data/marks.ts";
import { holdsPersonalValue, statePersonOf } from "../personal-data/process-state.ts";
import { processStateArgs } from "./deadlines.ts";

export interface CompiledState {
  // What every step's state goes through; `null` for a process that declares none.
  readonly schema: z.ZodType | null;
  readonly initial: object;
  readonly personal: PersonalMarks | null;
}

export interface CompileProcessStateFunction {
  (path: string, entry: ProcessEntry): CompiledState;
}

// A personal field reads as `null` once its person is forgotten, and the instance carries on, so
// the schema every step's state goes through takes `null` for it.
export const forgettable = (schema: z.ZodType, marks: PersonalMarks | null): z.ZodType => {
  if (marks === null || !(schema instanceof z.ZodObject)) return schema;
  const shape = schema.shape as Readonly<Record<string, z.ZodType>>;
  return schema.safeExtend(
    Object.fromEntries(
      Object.entries(shape)
        .filter(([field]) => marks.fields.includes(field))
        .map(([field, fieldSchema]) => [field, fieldSchema.nullable()]),
    ),
  );
};

// The state a process declares, at `path`, `aggregates.<aggregate>.processes.<key>`; throws
// `ConfigurationError` for one that is no Zod schema, that an empty object does not parse, or that
// starts with personal data.
export const compileProcessState: CompileProcessStateFunction = (path, entry) => {
  if (entry.module.state === undefined) return { schema: null, initial: {}, personal: null };
  const declared = entry.module.state(processStateArgs);
  if (!(declared instanceof z.ZodType)) {
    throw new ConfigurationError(`${path}: state must return a Zod schema`);
  }
  const personal = personalMarksOf({ schema: declared, path: `${path}.state` });
  const schema = forgettable(declared, personal);
  const initial = schema.safeParse({});
  if (!initial.success) {
    throw new ConfigurationError(
      `${path}: state schema must accept an empty object; give every field a default`,
    );
  }
  const data = initial.data as Readonly<Record<string, unknown>>;
  // So a start, which a restriction must never refuse, touches nobody.
  if (
    personal !== null &&
    (holdsPersonalValue(personal, data) ||
      statePersonOf({ marks: personal, state: data, instanceId: "" }) !== null)
  ) {
    throw new ConfigurationError(
      `${path}: the state starts with personal data; default its personal() and person() fields to null`,
    );
  }
  return { schema, initial: initial.data as object, personal };
};
