import type { SourceFile } from "./files.ts";
import { type FileResult, type MutantResult, mutantKey, type Report } from "./report.ts";
import { numberTests } from "./tests.ts";

export interface ShardReport {
  readonly report: Report;
  // The files the shard mutated. Its report also carries the others, as the incremental file
  // handed them in: those results are not the shard's to give.
  readonly files: ReadonlySet<string>;
}

export interface MergeReportsArgs {
  readonly shards: readonly ShardReport[];
  // The report the shards started from: it gives the files of a shard that left no report.
  readonly previous: Report | undefined;
  // The files the package mutates now; any other is gone.
  readonly keep: readonly SourceFile[];
  // A test file's current source, undefined once it is gone.
  readonly testSource: (path: string) => string | undefined;
}

export interface MergeReportsFunction {
  (args: MergeReportsArgs): Report;
}

// Stryker writes a mutant's duration only when it tests the mutant, so a mutant a shard reused
// takes the one the previous report kept. Without that, the plan would soon know no mutant's time.
const withDurations = (result: FileResult, earlier: FileResult | undefined): FileResult => {
  const durations = new Map(
    (earlier?.mutants ?? []).flatMap((mutant): [string, number][] =>
      mutant.duration === undefined ? [] : [[mutantKey(mutant), mutant.duration]],
    ),
  );
  return {
    ...result,
    mutants: result.mutants.map((mutant): MutantResult => {
      const duration = mutant.duration ?? durations.get(mutantKey(mutant));
      return duration === undefined ? mutant : { ...mutant, duration };
    }),
  };
};

// A shard's report lists only the tests that reach its own files, so the merged report lists the
// tests of every shard. Those of the previous report are listed too while their file is as that
// report knew it: the files of a shard that left no report keep the tests that killed their
// mutants, which no other shard may have run, and without them Stryker tests every one of those
// mutants again. A test whose file changed or is gone is not listed, and no mutant keeps it.
export const mergeReports: MergeReportsFunction = ({ shards, previous, keep, testSource }) => {
  const standing: Report | undefined = previous && {
    ...previous,
    testFiles: Object.fromEntries(
      Object.entries(previous.testFiles ?? {}).filter(
        ([path, { source }]) => source !== undefined && testSource(path) === source,
      ),
    ),
  };
  const sources: readonly Report[] = [
    ...shards.map(({ report }) => report),
    ...(standing === undefined ? [] : [standing]),
  ];
  const [first] = sources;
  if (first === undefined) throw new Error("No report to merge");
  const { testFiles, renumber } = numberTests({ reports: sources });

  const files: Record<string, FileResult> = {};
  for (const { path, source } of keep) {
    const shard = shards.find(({ files: owned }) => owned.has(path))?.report;
    const report = shard ?? standing;
    const result = report?.files[path];
    if (report !== undefined && result !== undefined) {
      files[path] = renumber(
        report,
        shard === undefined ? result : withDurations(result, previous?.files[path]),
      );
    }
    // Stryker leaves out a file it found no mutant in. Kept with none, the next plan knows the
    // file costs nothing instead of taking it for a new one.
    else if (shard !== undefined) files[path] = { language: "typescript", source, mutants: [] };
  }
  return { ...first, files, testFiles };
};
