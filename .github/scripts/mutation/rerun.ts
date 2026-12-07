import { NOT_TESTED_AGAIN } from "./mask.ts";
import type { Mode } from "./mode.ts";
import type { MutantResult, Report } from "./report.ts";

export interface NeverRunsFunction {
  (mutant: MutantResult): boolean;
}

// Stryker runs neither: an ignored mutant is never tested, and one no test covers fails no test.
export const neverRuns: NeverRunsFunction = ({ status }) =>
  status === "Ignored" || status === "NoCoverage";

export interface RunsAgainArgs {
  // The report the run starts from, which Stryker reads as its incremental file.
  readonly report: Report | undefined;
  // A test file's current source, undefined once it is gone.
  readonly testSource: (path: string) => string | undefined;
  readonly mode: Mode;
}

export interface RunsAgainFunction {
  // Whether a run tests again a mutant of the report, given whether a change to its file's
  // source reaches its code.
  (args: RunsAgainArgs): (mutant: MutantResult, changed: boolean) => boolean;
}

// What a run tests again of a report follows what changed since, as Stryker's incremental mode
// reads it, by test file where Stryker goes by test: every mutant whose code changed; a killed
// mutant none of whose killing tests is in a file left as it was; any other mutant a test of a
// changed file covers, and a survivor an earlier run left untested against such tests.
// Under `regressions` a survivor whose code is as it was runs only when no test that covered it
// is left as it was, since the mask has Stryker reuse it otherwise; under `full` every mutant runs.
export const runsAgain: RunsAgainFunction = ({ report, testSource, mode }) => {
  const unchangedTests = new Set<string>();
  for (const [path, testFile] of Object.entries(report?.testFiles ?? {})) {
    if (testFile.source === undefined || testSource(path) !== testFile.source) continue;
    for (const { id } of testFile.tests) unchangedTests.add(id);
  }
  const unchanged = (test: string): boolean => unchangedTests.has(test);
  return (mutant, changed) => {
    if (mode === "full" || changed) return true;
    const { status, coveredBy = [], killedBy = [] } = mutant;
    if (status === "Survived" && mode === "regressions") return !coveredBy.some(unchanged);
    if (status === "Killed") return !killedBy.some(unchanged);
    return !coveredBy.every(unchanged) || mutant.statusReason === NOT_TESTED_AGAIN;
  };
};
