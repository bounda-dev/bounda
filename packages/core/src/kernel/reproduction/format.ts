import { z } from "zod";
import type {
  DeadLetterErrorType,
  NewDeadLetter,
} from "../../adapter/storage/dead-letter-store.ts";
import { ValidationError } from "../../contracts/errors.ts";
import type { SeededEvent } from "../../testing/seed.ts";

export const REPRODUCTION_FORMAT = "bounda-reproduction";
export const REPRODUCTION_VERSION = 1;

/**
 * An event of the history a failure depends on, as it is stored, with what stands in for the
 * persons and the personal values it holds.
 */
export interface ReproducedEvent {
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly type: string;
  readonly schemaVersion: number;
  readonly timestamp: string;
  readonly payload: unknown;
  readonly metadata: {
    readonly correlationId: string;
    readonly causationId: string;
    readonly depth: number;
    readonly system: boolean;
    readonly actor?: string | undefined;
  };
}

/**
 * The dead letter of the failure, without the error's message, which may quote a person.
 */
export interface ReproducedLetter {
  readonly id: string;
  readonly kind: "policy" | "process" | "scheduled";
  readonly handler: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly aggregateType: string;
  readonly aggregateId: string;
  readonly instanceId?: string | undefined;
  readonly errorType: DeadLetterErrorType;
  readonly errorName: string;
  readonly errorCode?: string | undefined;
  readonly attempts: number;
  readonly firstFailedAt: string;
  readonly lastFailedAt: string;
  readonly payload?: unknown;
  readonly schemaVersion?: number | undefined;
  readonly scheduledAt?: string | undefined;
}

/**
 * What `createTestApp` takes as `reproduction` to fail again as a stored dead letter did: the
 * letter and the history its handler read. It is JSON, to commit beside the test.
 */
export interface Reproduction {
  readonly format: typeof REPRODUCTION_FORMAT;
  readonly version: typeof REPRODUCTION_VERSION;
  readonly letter: ReproducedLetter;
  /**
   * What every port the test gives no double of does when it is called: `resolve`, with nothing, or
   * `reject`, with an error of the class the letter names.
   */
  readonly ports: "resolve" | "reject";
  readonly events: readonly ReproducedEvent[];
}

const schemaVersion = z.number().int().positive();
const moment = z.iso.datetime({ offset: true });

const reproductionSchema: z.ZodType<Reproduction> = z.strictObject({
  format: z.literal(REPRODUCTION_FORMAT),
  version: z.literal(REPRODUCTION_VERSION),
  letter: z.strictObject({
    id: z.string(),
    kind: z.enum(["policy", "process", "scheduled"]),
    handler: z.string(),
    eventId: z.string(),
    eventType: z.string(),
    aggregateType: z.string(),
    aggregateId: z.string(),
    instanceId: z.string().optional(),
    errorType: z.enum(["terminal", "retriable_exhausted"]),
    errorName: z.string(),
    errorCode: z.string().optional(),
    attempts: z.number().int().nonnegative(),
    firstFailedAt: moment,
    lastFailedAt: moment,
    payload: z.json().optional(),
    schemaVersion: schemaVersion.optional(),
    scheduledAt: moment.optional(),
  }),
  ports: z.enum(["resolve", "reject"]),
  events: z.array(
    z.strictObject({
      aggregateType: z.string(),
      aggregateId: z.string(),
      type: z.string(),
      schemaVersion,
      timestamp: moment,
      payload: z.json(),
      metadata: z.strictObject({
        correlationId: z.string(),
        causationId: z.string(),
        depth: z.number().int().nonnegative(),
        system: z.boolean(),
        actor: z.string().optional(),
      }),
    }),
  ),
});

export interface ParseReproductionFunction {
  (reproduction: unknown): Reproduction;
}

export const parseReproduction: ParseReproductionFunction = (reproduction) => {
  const parsed = reproductionSchema.safeParse(reproduction);
  if (parsed.success) return parsed.data;
  throw new ValidationError(
    `The reproduction is not a file of ${REPRODUCTION_FORMAT}`,
    parsed.error.issues.map((issue) => ({
      path: issue.path.filter((key): key is string | number => typeof key !== "symbol"),
      message: issue.message,
    })),
  );
};

export interface SeedsOfFunction {
  (reproduction: Reproduction): readonly SeededEvent[];
}

// What stands in for its personal values is nobody's, so none is sealed.
export const seedsOf: SeedsOfFunction = ({ events }) =>
  events.map(({ timestamp, metadata: { actor, ...metadata }, ...event }) => ({
    ...event,
    timestamp: new Date(timestamp),
    metadata: { ...metadata, ...(actor === undefined ? {} : { actor }) },
  }));

export interface LetterOfFunction {
  (reproduction: Reproduction): NewDeadLetter;
}

export const letterOf: LetterOfFunction = ({ letter }) =>
  // The file has no key for what the letter lacks.
  ({ ...letter, person: null, errorMessage: "" }) as NewDeadLetter;
