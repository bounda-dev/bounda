import type { z } from "zod";
import { upcastPayload } from "../aggregate/upcasting.ts";
import type { PersonalMarks } from "../personal-data/marks.ts";
import { forgettable } from "../process/state-schema.ts";
import type { StoredSampleReason } from "./problem.ts";

export interface PayloadShape<Context> {
  readonly upcasts: readonly ((payload: never, context: Context) => unknown)[];
  readonly schemaVersion: number;
  readonly schema: z.ZodType | null;
  readonly personal: PersonalMarks | null;
}

export interface CheckPayloadArgs<Context> {
  readonly shape: PayloadShape<Context>;
  readonly schemaVersion: number;
  readonly value: unknown;
  readonly context: Context;
}

export interface PayloadProblem {
  readonly reason: StoredSampleReason;
  readonly path?: string;
  readonly message: string;
}

export interface CheckPayloadFunction {
  <Context>(args: CheckPayloadArgs<Context>): readonly PayloadProblem[];
}

// A personal field may be `null`: every sealed value of a sample is.
export const checkPayload: CheckPayloadFunction = ({ shape, schemaVersion, value, context }) => {
  if (schemaVersion > shape.schemaVersion) {
    return [
      {
        reason: "ahead",
        message: `Written in schema version ${schemaVersion}, past the ${shape.schemaVersion} this code reads`,
      },
    ];
  }
  // Each step knows its own position, so a throw names the step.
  let step = schemaVersion;
  const tracked = shape.upcasts.map((upcast, index) => (payload: never, at: typeof context) => {
    step = index + 1;
    return upcast(payload, at);
  });
  let upcast: unknown;
  try {
    upcast = upcastPayload(tracked, schemaVersion, value, context);
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    return [
      {
        reason: "upcast",
        message: `The upcast from schema version ${step} to ${step + 1} threw: ${cause}`,
      },
    ];
  }
  if (shape.schema === null) return [];
  const parsed = forgettable(shape.schema, shape.personal).safeParse(upcast);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => ({
    reason: "schema",
    ...(issue.path.length === 0 ? {} : { path: issue.path.map(String).join(".") }),
    message: issue.message,
  }));
};
