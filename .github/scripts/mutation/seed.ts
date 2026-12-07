import type { SourceFile } from "./files.ts";
import type { FileResult, Report } from "./report.ts";
import { neverRuns, type RunsAgainArgs, runsAgain } from "./rerun.ts";
import { numberTests } from "./tests.ts";

export interface SeedReportArgs extends Omit<RunsAgainArgs, "report"> {
  // The package's reports of earlier runs, the closest to this one first: the pull request's last,
  // then main's.
  readonly candidates: readonly Report[];
  // The files the package mutates now.
  readonly files: readonly SourceFile[];
}

interface Holder {
  readonly report: Report;
  readonly result: FileResult;
}

export interface SeedReportFunction {
  (args: SeedReportArgs): Report | undefined;
}

// The report a run starts from, which Stryker reads as its incremental file. No single earlier
// report is the closest for every file: a pull request's last run knows its own changes, and
// main's knows what landed since, tests included. So each file comes from the report that
// mutated the source it has now and leaves the fewest of its mutants to run again, the first of
// those that tie, or failing that from the first that holds the file at all. Taken whole from
// one report, the other's work would run again in every run until main catches up.
export const seedReport: SeedReportFunction = ({ candidates, files, testSource, mode }) => {
  const [first] = candidates;
  if (first === undefined || candidates.length === 1) return first;
  const { testFiles, renumber } = numberTests({ reports: candidates, testSource });
  const runs = new Map(
    candidates.map((report) => [report, runsAgain({ report, testSource, mode })]),
  );
  const owed = ({ report, result }: Holder): number =>
    result.mutants.filter((mutant) => !neverRuns(mutant) && runs.get(report)?.(mutant, false))
      .length;
  const seeded: Record<string, FileResult> = {};
  for (const { path, source } of files) {
    const holders = candidates.flatMap((report): Holder[] => {
      const result = report.files[path];
      return result === undefined ? [] : [{ report, result }];
    });
    const current = holders.filter(({ result }) => result.source === source);
    const left = new Map(current.map((holder) => [holder, owed(holder)]));
    // The sort is stable: of the reports that tie, the first stays first.
    const [chosen] =
      current.length === 0
        ? holders
        : current.toSorted((one, other) => (left.get(one) ?? 0) - (left.get(other) ?? 0));
    if (chosen !== undefined) seeded[path] = renumber(chosen.report, chosen.result);
  }
  return { ...first, files: seeded, testFiles };
};
