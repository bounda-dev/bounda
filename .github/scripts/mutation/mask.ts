import type { Mode } from "./mode.ts";
import {
  type FileResult,
  type MutantResult,
  mutantKey,
  type Report,
  type TestFile,
  testKey,
} from "./report.ts";
import { unchangedTests } from "./tests.ts";

// The reason a survivor carries once tests that cover it have changed and no run has tested it
// against them. The plan reads it to know what an incremental run still owes, and the report
// shows it beside the mutant.
export const NOT_TESTED_AGAIN =
  "Survived an earlier run. Tests that cover it have changed since, and no run has tested it against them yet.";

// Stryker copies the reason of a result it reuses and writes its own on one it tests, so this
// one, which no run of Stryker writes, tells the masked results it reused. What follows the
// prefix names the mutant in the report the mask was laid on.
const MASKED = "bounda:masked:";

export interface MaskVerdictsArgs {
  // The report the run starts from.
  readonly report: Report;
  // A test file's current source, undefined once it is gone.
  readonly testSource: (path: string) => string | undefined;
  readonly mode: Mode;
}

export interface MaskVerdictsFunction {
  (args: MaskVerdictsArgs): Report;
}

// Stryker's incremental mode tests again a mutant no test killed whenever a test that covers it
// is new or edited, in case it now kills it. Those runs are the longest a mutant has, a
// survivor's every covering test to the end and a timeout's whole time limit, and Stryker has no
// option to leave them out. But it reuses a killed mutant while one of its killing tests is
// unchanged: so such a mutant goes in as killed by every test that covered it, and
// `unmaskVerdicts` gives it back its verdict.
// - A survivor, under `regressions`: its verdict can only improve, and an `incremental` run
//   tests it against the tests it is owed.
// - A mutant that timed out, while every test that covered it is as it was: the one that ran
//   out of time still does, so it stays detected whatever a new test does. Under `incremental`
//   too: killed or timed out, the score is the same.
// Whatever else a change invalidates, Stryker still tests.
export const maskVerdicts: MaskVerdictsFunction = ({ report, testSource, mode }) => {
  if (mode === "full") return report;
  const unchanged = unchangedTests({ report, testSource });
  const stands = ({ status, coveredBy = [] }: MutantResult): boolean =>
    coveredBy.length > 0 &&
    ((status === "Survived" && mode === "regressions") ||
      (status === "Timeout" && coveredBy.every((test) => unchanged.has(test))));
  return {
    ...report,
    files: Object.fromEntries(
      Object.entries(report.files).map(([path, result]): [string, FileResult] => [
        path,
        {
          ...result,
          mutants: result.mutants.map((mutant, index): MutantResult => {
            if (!stands(mutant)) return mutant;
            const { coveredBy = [] } = mutant;
            return {
              ...mutant,
              status: "Killed",
              killedBy: coveredBy,
              statusReason: `${MASKED}${index}:${path}`,
            };
          }),
        },
      ]),
    ),
  };
};

export interface UnmaskVerdictsArgs {
  // What Stryker reported of a run on the masked seed.
  readonly report: Report;
  // The report the mask was laid on.
  readonly seed: Report;
}

export interface UnmaskVerdictsFunction {
  (args: UnmaskVerdictsArgs): Report;
}

const masks = ({ status, coveredBy = [] }: MutantResult): boolean =>
  (status === "Survived" || status === "Timeout") && coveredBy.length > 0;

const maskedIn = (seed: Report, reason: string): MutantResult => {
  const [index = "", ...path] = reason.slice(MASKED.length).split(":");
  const mutant = seed.files[path.join(":")]?.mutants[Number(index)];
  if (mutant === undefined || !masks(mutant)) {
    throw new Error(
      `The seed holds neither a survivor nor a timeout for the masked result "${reason}"`,
    );
  }
  return mutant;
};

const sameSource = (one: TestFile | undefined, other: TestFile | undefined): boolean =>
  one?.source !== undefined && one.source === other?.source;

// Every masked result Stryker reused has its verdict again. On a survivor Stryker lists the
// tests that cover it now, which would tell the next run that it survived them all. So it keeps
// only the tests it was in fact run against, those of the seed whose file has not changed, and
// when others cover it now it says so with NOT_TESTED_AGAIN: an incremental run then finds them
// new and tests it. A timeout owes nothing, and keeps the tests that cover it now.
//
// It throws when a survivor or a timeout comes back killed with neither the mask's reason nor a
// duration, which Stryker writes on every mutant it tests: Stryker would have stopped copying
// the reason, and every masked mutant would count as killed.
export const unmaskVerdicts: UnmaskVerdictsFunction = ({ report, seed }) => {
  // By key, not by id: tests that share a file, a name and a start, as one test run in two
  // environments does, are one test to a report read as an incremental file.
  const keysNow = new Map(
    Object.entries(report.testFiles ?? {}).flatMap(([path, { tests }]) =>
      tests.map((test): [string, string] => [test.id, testKey(path, test)]),
    ),
  );
  const keysThen = new Map(
    Object.entries(seed.testFiles ?? {}).flatMap(([path, testFile]) =>
      sameSource(testFile, report.testFiles?.[path])
        ? testFile.tests.map((test): [string, string] => [test.id, testKey(path, test)])
        : [],
    ),
  );
  const keysOf = (keys: ReadonlyMap<string, string>, ids: readonly string[] = []): Set<string> =>
    new Set(
      ids.flatMap((id) => {
        const key = keys.get(id);
        return key === undefined ? [] : [key];
      }),
    );

  const unmask = (mutant: MutantResult): MutantResult => {
    const { statusReason: reason, killedBy: _killedBy, ...rest } = mutant;
    if (reason === undefined || !reason.startsWith(MASKED)) return mutant;
    if (mutant.status !== "Killed") {
      throw new Error(`A ${mutant.status} mutant carries the mask's reason "${reason}"`);
    }
    const masked = maskedIn(seed, reason);
    if (masked.status === "Timeout") {
      return {
        ...rest,
        status: "Timeout",
        ...(masked.statusReason === undefined ? {} : { statusReason: masked.statusReason }),
      };
    }
    const ranAgainst = keysOf(keysThen, masked.coveredBy);
    const { coveredBy = [] } = mutant;
    const survived = coveredBy.filter((id) => ranAgainst.has(keysNow.get(id) ?? ""));
    return {
      ...rest,
      status: "Survived",
      ...(survived.length < coveredBy.length
        ? { statusReason: NOT_TESTED_AGAIN, coveredBy: survived }
        : {}),
    };
  };

  const unmasked = Object.fromEntries(
    Object.entries(report.files).map(([path, result]): [string, FileResult] => [
      path,
      { ...result, mutants: result.mutants.map(unmask) },
    ]),
  );

  for (const [path, result] of Object.entries(seed.files)) {
    const now = report.files[path];
    if (now === undefined || now.source !== result.source) continue;
    const undetected = new Set(result.mutants.filter(masks).map(mutantKey));
    const lost = now.mutants.find(
      (mutant) =>
        undetected.has(mutantKey(mutant)) &&
        mutant.status === "Killed" &&
        mutant.duration === undefined &&
        !mutant.statusReason?.startsWith(MASKED),
    );
    if (lost !== undefined) {
      throw new Error(
        `Stryker reused a masked mutant of ${path} without the mask's reason: it no longer copies the reason of a result it reuses, and unmaskVerdicts cannot tell the survivors and the timeouts from the mutants it killed`,
      );
    }
  }

  return { ...report, files: unmasked };
};

export interface SettleSurvivorsFunction {
  (report: Report): Report;
}

// A run without the mask has tested every survivor a new or edited test covers. One that still
// carries NOT_TESTED_AGAIN was reused because, by Stryker's finer account, no test that covers it
// is new: its verdict stands, and the reason goes.
export const settleSurvivors: SettleSurvivorsFunction = (report) => ({
  ...report,
  files: Object.fromEntries(
    Object.entries(report.files).map(([path, result]): [string, FileResult] => [
      path,
      {
        ...result,
        mutants: result.mutants.map((mutant): MutantResult => {
          if (mutant.statusReason !== NOT_TESTED_AGAIN) return mutant;
          const { statusReason: _reason, ...rest } = mutant;
          return rest;
        }),
      },
    ]),
  ),
});

export interface OwesSurvivorsFunction {
  (report: Report): boolean;
}

// Whether a run without the mask still has survivors to test.
export const owesSurvivors: OwesSurvivorsFunction = (report) =>
  Object.values(report.files).some(({ mutants }) =>
    mutants.some(({ statusReason }) => statusReason === NOT_TESTED_AGAIN),
  );
