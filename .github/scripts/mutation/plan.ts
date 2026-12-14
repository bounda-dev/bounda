import { type Changes, changesBetween } from "./changes.ts";
import type { SourceFile } from "./files.ts";
import { DEFAULT_PACE, type Pace } from "./pace.ts";
import type { FileResult, MutantResult, Report } from "./report.ts";
import { neverRuns, type RunsAgainArgs, runsAgain } from "./rerun.ts";

export interface PlanShardsArgs extends RunsAgainArgs {
  readonly files: readonly SourceFile[];
  readonly shards: number;
  // The report of the code before the change, where it differs from `report`: what the change
  // moved out of its files, a run of the change may already have left in its own report.
  readonly base?: Report | undefined;
  readonly pace?: Pace;
}

export interface Shard {
  readonly files: readonly string[];
  // The mutants it is predicted to run again.
  readonly mutants: number;
  // The minutes its mutants are predicted to take at a pace factor of one, which the run measures
  // its pace against.
  readonly work: number;
  // The minutes its job is predicted to take.
  readonly minutes: number;
}

export interface PlanShardsFunction {
  (args: PlanShardsArgs): readonly Shard[];
}

export interface PlanFewestShardsArgs extends Omit<PlanShardsArgs, "shards"> {
  readonly maxShards: number;
  // The most minutes a shard should take, which maxShards shards may not be enough for.
  readonly targetMinutes: number;
}

export interface PlanFewestShardsFunction {
  (args: PlanFewestShardsArgs): readonly Shard[];
}

// Measured on GitHub's ubuntu-latest runners over fifteen `core` shards, full and incremental runs:
// after its setup a job took its mutants' durations, each plus MUTANT_OVERHEAD_MS, spread over
// RUNNER_PARALLELISM. Other packages differ, which the pace measured by each run makes up for.
const MUTANT_OVERHEAD_MS = 210;
const RUNNER_PARALLELISM = 2.45;

// What a mutant Stryker reuses still costs. Above zero, so files without predicted work still
// spread across the shards by size.
const REUSED_MUTANT_MS = 1;

// Stand-ins, from the same runs, for figures a report without measured mutants cannot give. The
// mutants per character are those Stryker runs.
const DEFAULT_MS_PER_TEST = 50;
const DEFAULT_MUTANT_MS = 900;
const DEFAULT_MUTANTS_PER_CHARACTER = 1 / 60;

// How many tests' worth of the report's pace a file's own is weighed against: what best predicted,
// on those runs, the durations of a file's mutants from a sample of them.
const PRIOR_TESTS = 200;

interface Mean {
  sum: number;
  count: number;
}

const emptyMean = (): Mean => ({ sum: 0, count: 0 });

const add = (mean: Mean, sum: number, count = 1): void => {
  mean.sum += sum;
  mean.count += count;
};

const meanOf = (mean: Mean | undefined): number | undefined =>
  mean === undefined || mean.count === 0 ? undefined : mean.sum / mean.count;

const paceOf = (mutants: readonly MutantResult[]): Mean => {
  const pace = emptyMean();
  for (const { duration, testsCompleted } of mutants) {
    if (duration !== undefined && testsCompleted !== undefined) add(pace, duration, testsCompleted);
  }
  return pace;
};

// What a file's mutants' runs will take, in milliseconds. Stryker records a duration only for the
// mutants a run tests, so a reused one is estimated from the tests it ran, at the milliseconds per
// test of the file's measured mutants weighed against PRIOR_TESTS at the report's (its tests may
// be slower or faster than most), or failing that from the mean duration of its status.
const runTimeOf = (
  report: Report | undefined,
): ((result: FileResult) => (mutant: MutantResult) => number) => {
  const all = emptyMean();
  const byStatus = new Map<string, Mean>();
  const results = Object.values(report?.files ?? {});
  for (const { status, duration } of results.flatMap(({ mutants }) => mutants)) {
    if (duration === undefined) continue;
    add(all, duration);
    const ofStatus = byStatus.get(status) ?? emptyMean();
    add(ofStatus, duration);
    byStatus.set(status, ofStatus);
  }
  const reportPace =
    meanOf(paceOf(results.flatMap(({ mutants }) => mutants))) ?? DEFAULT_MS_PER_TEST;
  const fallback = meanOf(all) ?? DEFAULT_MUTANT_MS;
  return ({ mutants }) => {
    const pace = paceOf(mutants);
    const msPerTest = (pace.sum + reportPace * PRIOR_TESTS) / (pace.count + PRIOR_TESTS);
    return (mutant) => {
      if (neverRuns(mutant)) return 0;
      const { status, duration, testsCompleted } = mutant;
      const ms =
        duration ??
        (testsCompleted === undefined
          ? (meanOf(byStatus.get(status)) ?? fallback)
          : testsCompleted * msPerTest);
      return ms + MUTANT_OVERHEAD_MS;
    };
  };
};

interface Cost {
  readonly path: string;
  readonly ms: number;
  readonly mutants: number;
}

const workOf = (ms: number): number => ms / 60_000 / RUNNER_PARALLELISM;

interface Load {
  readonly files: string[];
  ms: number;
  mutants: number;
}

const reachedBy =
  (changes: Changes) =>
  ({ location }: MutantResult): boolean =>
    location === undefined || changes.reaches(location.start.line, location.end.line);

// A file's cost is the time Stryker will take on the mutants it runs again (`runsAgain`).
// Mutants differ in cost by orders of magnitude, as a file covered by whole-app tests runs them
// for each mutant, so the files are weighed by time, not count. Sorted heaviest first.
const costsOf = ({
  files,
  report,
  base = report,
  testSource,
  mode,
}: Omit<PlanShardsArgs, "shards" | "pace">): readonly Cost[] => {
  const runs = runsAgain({ report, testSource, mode });
  const runTime = runTimeOf(report);
  const counted = files.filter(({ path }) => report?.files[path] !== undefined);
  const characters = counted.reduce((sum, { source }) => sum + source.length, 0);
  const counts = { mutants: 0, run: 0, ms: 0 };
  for (const { path } of counted) {
    const result = report?.files[path];
    if (result === undefined) continue;
    const timeOf = runTime(result);
    for (const mutant of result.mutants) {
      counts.mutants += 1;
      if (neverRuns(mutant)) continue;
      counts.run += 1;
      counts.ms += timeOf(mutant);
    }
  }
  const mutantsPerCharacter =
    characters === 0 || counts.mutants === 0
      ? DEFAULT_MUTANTS_PER_CHARACTER
      : counts.run / characters;
  const msPerMutant =
    counts.run === 0 ? DEFAULT_MUTANT_MS + MUTANT_OVERHEAD_MS : counts.ms / counts.run;

  // What the change took out of the files of the code before it, those it leaves shorter and
  // those it removes: the characters, and the time of the mutants it reaches in them.
  const taken = { characters: 0, time: emptyMean() };
  const sources = new Map(files.map(({ path, source }) => [path, source]));
  for (const [path, result] of Object.entries(base?.files ?? {})) {
    const source = sources.get(path);
    if (source === result.source) continue;
    const changes = source === undefined ? undefined : changesBetween(result.source, source);
    if (changes !== undefined && changes.removed === 0) continue;
    taken.characters += changes?.removed ?? result.source.length;
    const reached = changes === undefined ? () => true : reachedBy(changes);
    const timeOf = runTime(result);
    for (const mutant of result.mutants) {
      if (!neverRuns(mutant) && reached(mutant)) add(taken.time, timeOf(mutant));
    }
  }

  const heldCost = ({ path, source }: SourceFile, result: FileResult): Cost => {
    // Stryker reuses the mutants of a changed file whose code the change does not reach.
    const changes = result.source === source ? undefined : changesBetween(result.source, source);
    const reached = changes === undefined ? () => false : reachedBy(changes);
    // The mutants of the lines a change removed or edited stand for those of the lines that
    // replace them, fewer when it left fewer characters.
    const kept =
      changes === undefined || changes.lost === 0 ? 1 : 1 - changes.removed / changes.lost;
    const lost = ({ location }: MutantResult): boolean =>
      changes !== undefined &&
      location !== undefined &&
      changes.loses(location.start.line, location.end.line);
    const timeOf = runTime(result);
    const whole = emptyMean();
    let ms = 0;
    let mutants = 0;
    for (const mutant of result.mutants) {
      if (neverRuns(mutant)) continue;
      const time = timeOf(mutant);
      const within = reached(mutant);
      add(whole, time);
      if (runs(mutant, within)) {
        const share = lost(mutant) ? kept : 1;
        ms += time * share;
        mutants += share;
      } else {
        ms += REUSED_MUTANT_MS;
      }
    }
    // The code a change adds brings mutants no report knows: as many as its size suggests, each
    // at the pace of the file's own, whose tests they share.
    const added = (changes?.added ?? 0) * mutantsPerCharacter;
    return {
      path,
      ms: ms + added * (meanOf(whole) ?? msPerMutant),
      mutants: mutants + added,
    };
  };

  const held = files.flatMap((file) => {
    const result = report?.files[file.path];
    return result === undefined ? [] : [heldCost(file, result)];
  });
  const lacked = files.filter(({ path }) => report?.files[path] === undefined);
  // A file the report lacks holds new code, at the report's pace, or code a change took out of
  // other files, whose mutants keep the tests they had and so their pace: as much of it as those
  // files lost.
  const lackedCharacters = lacked.reduce((sum, { source }) => sum + source.length, 0);
  const moved = lackedCharacters === 0 ? 0 : Math.min(1, taken.characters / lackedCharacters);
  const msPerLackedMutant = moved * (meanOf(taken.time) ?? msPerMutant) + (1 - moved) * msPerMutant;

  return [
    ...held,
    ...lacked.map(({ path, source }) => {
      const mutants = source.length * mutantsPerCharacter;
      return { path, ms: mutants * msPerLackedMutant, mutants };
    }),
  ].sort((a, b) => b.ms - a.ms || (a.path < b.path ? -1 : 1));
};

// The files go to the shards heaviest first, each to the lightest shard, so a pull request's work
// spreads out instead of landing wherever a file happens to hash.
const pack = (costs: readonly Cost[], shards: number, pace: Pace): readonly Shard[] => {
  const plan = Array.from({ length: shards }, (): Load => ({ files: [], ms: 0, mutants: 0 }));
  for (const { path, ms, mutants } of costs) {
    const lightest = plan.reduce((best, shard) => (shard.ms < best.ms ? shard : best));
    lightest.files.push(path);
    lightest.ms += ms;
    lightest.mutants += mutants;
  }
  return plan.map(({ files: paths, ms, mutants }) => ({
    files: paths.sort(),
    mutants,
    work: workOf(ms),
    minutes: pace.setupMinutes + workOf(ms) * pace.factor,
  }));
};

export const planShards: PlanShardsFunction = ({ shards, pace = DEFAULT_PACE, ...args }) =>
  pack(costsOf(args), shards, pace);

// Every shard is a runner held, with its own setup, out of the few a repository runs at once: a
// pull request takes as many as bring its shards under the target, so a small change leaves the
// rest to the jobs of other pull requests. A file is the least a shard takes, so one over the
// target stands alone and asks for no more. The shards beside it keep to the target all the same:
// a prediction may be off several times over, which a shard at the target absorbs and one filled
// as far as the slowest takes past its job's timeout.
export const planFewestShards: PlanFewestShardsFunction = ({
  maxShards,
  targetMinutes,
  pace = DEFAULT_PACE,
  ...args
}) => {
  const costs = costsOf(args);
  const running = new Set(costs.filter(({ mutants }) => mutants > 0).map(({ path }) => path));
  const alone = ({ files }: Shard): boolean =>
    files.filter((path) => running.has(path)).length <= 1;
  for (let shards = 1; ; shards += 1) {
    const plan = pack(costs, shards, pace);
    if (
      shards >= maxShards ||
      plan.every((shard) => shard.minutes <= targetMinutes || alone(shard))
    ) {
      return plan;
    }
  }
};
