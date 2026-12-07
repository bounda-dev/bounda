import {
  type FileResult,
  type MutantResult,
  type Report,
  type TestDefinition,
  type TestFile,
  testKey,
} from "./report.ts";

export interface UnchangedTestsArgs {
  readonly report: Report | undefined;
  // A test file's current source, undefined once it is gone.
  readonly testSource: (path: string) => string | undefined;
}

export interface UnchangedTestsFunction {
  (args: UnchangedTestsArgs): ReadonlySet<string>;
}

// The ids, in the report, of the tests whose file is as the report holds it.
export const unchangedTests: UnchangedTestsFunction = ({ report, testSource }) => {
  const unchanged = new Set<string>();
  for (const [path, testFile] of Object.entries(report?.testFiles ?? {})) {
    if (testFile.source === undefined || testSource(path) !== testFile.source) continue;
    for (const { id } of testFile.tests) unchanged.add(id);
  }
  return unchanged;
};

export interface NumberTestsArgs {
  // The reports whose tests the merged report lists. Of a test file they hold with different
  // sources, the merged report keeps the first report's.
  readonly reports: readonly Report[];
  // A test file's source now, when known: a report holding that source wins over an earlier one.
  readonly testSource?: (path: string) => string | undefined;
}

export interface NumberedTests {
  readonly testFiles: Readonly<Record<string, TestFile>>;
  // A file's result out of `report`, its mutants' tests under the merged numbers.
  readonly renumber: (report: Report, result: FileResult) => FileResult;
}

export interface NumberTestsFunction {
  (args: NumberTestsArgs): NumberedTests;
}

// Test ids are only unique within one report, so reports merged into one number their tests anew,
// and every mutant's `coveredBy` and `killedBy` follow. Without that, the merged report, read as
// an incremental file, would credit a kill to the wrong test.
//
// A test is the same across reports only where its file's source is: a mutant's result says
// nothing about a test edited since, whatever its name. So a mutant taken from a report that holds
// another source of a test file than the merged report keeps loses its tests of that file, and the
// next run tests it against them instead of taking the old verdict for the new test.
//
// A report leaves out the new tests that cover none of its mutants, so a test file takes the
// tests of every report that holds its kept source: one missing would be new to every later run,
// which would test again each mutant it covers.
export const numberTests: NumberTestsFunction = ({ reports, testSource }) => {
  const kept = new Map<string, string | undefined>();
  for (const report of reports) {
    for (const [path, { source }] of Object.entries(report.testFiles ?? {})) {
      if (!kept.has(path) || (source !== undefined && source === testSource?.(path))) {
        kept.set(path, source);
      }
    }
  }
  const keeps = (path: string, { source }: TestFile): boolean =>
    kept.has(path) && kept.get(path) === source;

  const idByKey = new Map<string, string>();
  const testFiles: Record<string, TestFile> = {};
  for (const report of reports) {
    for (const [path, testFile] of Object.entries(report.testFiles ?? {})) {
      if (!keeps(path, testFile)) continue;
      const added = testFile.tests.flatMap((test): TestDefinition[] => {
        const key = testKey(path, test);
        if (idByKey.has(key)) return [];
        const id = String(idByKey.size);
        idByKey.set(key, id);
        return [{ ...test, id }];
      });
      const merged = testFiles[path] ?? { ...testFile, tests: [] };
      testFiles[path] = { ...merged, tests: [...merged.tests, ...added] };
    }
  }

  const numbers = new Map<Report, ReadonlyMap<string, string>>();
  const numbersOf = (report: Report): ReadonlyMap<string, string> => {
    const known = numbers.get(report);
    if (known !== undefined) return known;
    const ids = new Map<string, string>();
    for (const [path, testFile] of Object.entries(report.testFiles ?? {})) {
      if (!keeps(path, testFile)) continue;
      for (const test of testFile.tests) {
        const id = idByKey.get(testKey(path, test));
        if (id !== undefined) ids.set(test.id, id);
      }
    }
    numbers.set(report, ids);
    return ids;
  };

  const renumber: NumberedTests["renumber"] = (report, result) => {
    const ids = numbersOf(report);
    // Tests that share a file, a name and a start share a number, which a mutant then lists once.
    const map = (old: readonly string[] | undefined): readonly string[] | undefined =>
      old && [
        ...new Set(
          old.flatMap((id) => {
            const merged = ids.get(id);
            return merged === undefined ? [] : [merged];
          }),
        ),
      ];
    return {
      ...result,
      mutants: result.mutants.map((mutant): MutantResult => {
        const coveredBy = map(mutant.coveredBy);
        const killedBy = map(mutant.killedBy);
        return {
          ...mutant,
          ...(coveredBy === undefined ? {} : { coveredBy }),
          ...(killedBy === undefined ? {} : { killedBy }),
        };
      }),
    };
  };

  return { testFiles, renumber };
};
