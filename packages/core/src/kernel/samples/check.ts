import { ValidationError } from "../../contracts/errors.ts";
import type { Registry } from "../../modules/registry.ts";
import { validateRegistry } from "../../modules/validate.ts";
import { buildAggregates } from "../aggregate/build-aggregates.ts";
import { checkCommandSamples } from "./check-commands.ts";
import { checkEventSamples } from "./check-events.ts";
import { checkProcessStateSamples } from "./check-process-states.ts";
import { storedSamplesSchema } from "./format.ts";
import type { StoredSampleProblem } from "./problem.ts";

export interface CheckStoredSamplesArgs {
  readonly registry: Registry;
  /** The parsed content of a file `bounda samples capture` wrote. */
  readonly samples: unknown;
}

export interface CheckStoredSamplesFunction {
  (args: CheckStoredSamplesArgs): readonly StoredSampleProblem[];
}

/**
 * Reads each sample of a captured file as the app would read it from its store today: through the
 * upcasts of its type and version, then against the current schema, where a personal field may be
 * `null` as the sealed values of the file are. Returns what could not be read, one problem for
 * each field a schema refuses, or an empty list. The registry is built, not booted: no store,
 * port or adapter is touched.
 *
 * Use it in a test: `expect(checkStoredSamples({ registry, samples })).toEqual([])`.
 *
 * Throws a `ValidationError` for a file that is not one of Bounda's, or of a version this code
 * does not read, and the `ConfigurationError` of a registry that cannot be built.
 */
export const checkStoredSamples: CheckStoredSamplesFunction = ({ registry, samples }) => {
  const parsed = storedSamplesSchema.safeParse(samples);
  if (!parsed.success) {
    throw new ValidationError(
      "The stored samples are not a file of bounda-stored-samples",
      parsed.error.issues.map((issue) => ({
        path: issue.path.filter((key): key is string | number => typeof key !== "symbol"),
        message: issue.message,
      })),
    );
  }
  const aggregates = buildAggregates({ registry: validateRegistry(registry), ports: {} });
  return [
    ...checkEventSamples({ aggregates, samples: parsed.data.events }),
    ...checkProcessStateSamples({ aggregates, samples: parsed.data.processStates }),
    ...checkCommandSamples({ aggregates, samples: parsed.data.scheduledCommands }),
  ];
};
