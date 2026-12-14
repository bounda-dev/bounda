// What a package's shard jobs take beyond the work the plan predicts from its report: the minutes
// before Stryker tests its first mutant (checkout, install, build, the initial test run), and how
// many minutes each minute of predicted work takes. Both differ widely between packages: tests
// that wait on a database container or on workerd leave the runner's cores idle, and a suite's
// initial run grows with it. Each run measures them and leaves them for the next run's plan.
export interface Pace {
  readonly setupMinutes: number;
  readonly factor: number;
}

// What the plan assumes of a package no run has measured yet.
export const DEFAULT_PACE: Pace = { setupMinutes: 2, factor: 1 };

export interface ShardTiming {
  // The minutes of work the plan predicted for the shard, at a factor of one.
  readonly work: number;
  // Until Stryker's initial test run ended, undefined when it never did.
  readonly setupMinutes: number | undefined;
  // From then until Stryker ended or the job was cut.
  readonly mutateMinutes: number;
  // Whether Stryker ended.
  readonly finished: boolean;
  // Whether the job's timeout cut it: it took at least as long as it measured. A shard that
  // neither finished nor was cut failed, and says nothing of the factor.
  readonly cut: boolean;
}

export interface MeasurePaceArgs {
  // The pace the plan used, measured by earlier runs.
  readonly previous: Pace | undefined;
  readonly timings: readonly ShardTiming[];
}

export interface MeasurePaceFunction {
  (args: MeasurePaceArgs): Pace | undefined;
}

// Below this much predicted work a run's shards say little about the factor: their setup and a
// few slow mutants are most of what they take.
const LEAST_WORK_MINUTES = 2;
const FACTOR_RANGE = [0.25, 4] as const;

const clamp = (factor: number): number =>
  Math.min(FACTOR_RANGE[1], Math.max(FACTOR_RANGE[0], factor));

// Half the previous pace and half this run's: one run's shards vary by a quarter either way for
// the same predicted work, so a single run moves the pace without setting it.
const blend = (previous: number | undefined, measured: number | undefined): number | undefined =>
  measured === undefined ? previous : previous === undefined ? measured : (previous + measured) / 2;

const round = (value: number): number => Math.round(value * 100) / 100;

export const measurePace: MeasurePaceFunction = ({ previous, timings }) => {
  const started = timings.filter(({ setupMinutes }) => setupMinutes !== undefined);
  const setup =
    started.length === 0
      ? undefined
      : started.reduce((sum, { setupMinutes = 0 }) => sum + setupMinutes, 0) / started.length;
  const finished = started.filter(({ finished: ended }) => ended);
  const work = finished.reduce((sum, timing) => sum + timing.work, 0);
  const ratio =
    work < LEAST_WORK_MINUTES
      ? undefined
      : finished.reduce((sum, { mutateMinutes }) => sum + mutateMinutes, 0) / work;
  // A cut shard only says the factor is at least what it got through.
  const floor = started
    .filter((timing) => timing.cut && timing.work >= LEAST_WORK_MINUTES)
    .reduce<number | undefined>(
      (most, { work: cut, mutateMinutes }) => Math.max(most ?? 0, mutateMinutes / cut),
      undefined,
    );
  const factor =
    ratio === undefined && floor === undefined
      ? undefined
      : clamp(Math.max(ratio ?? 0, floor ?? 0));
  const setupMinutes = blend(previous?.setupMinutes, setup);
  const blended = blend(previous?.factor, factor);
  if (setupMinutes === undefined && blended === undefined) return undefined;
  return {
    setupMinutes: round(setupMinutes ?? DEFAULT_PACE.setupMinutes),
    factor: round(blended ?? DEFAULT_PACE.factor),
  };
};

export interface ParsePaceFunction {
  (text: string): Pace | undefined;
}

// A pace file as a run wrote it, or nothing when it is not one.
export const parsePace: ParsePaceFunction = (text) => {
  const { setupMinutes, factor } = JSON.parse(text) as Partial<Record<keyof Pace, unknown>>;
  return typeof setupMinutes === "number" &&
    setupMinutes >= 0 &&
    typeof factor === "number" &&
    factor > 0
    ? { setupMinutes, factor }
    : undefined;
};
