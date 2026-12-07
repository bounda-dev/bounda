import {
  type FileResult,
  type MutantResult,
  mutantKey,
  type Report,
  type TestFile,
  testKey,
} from "./report.ts";

// The reason a survivor carries once tests that cover it have changed and no run has tested it
// against them. The plan reads it to know what an incremental run still owes, and the report
// shows it beside the mutant.
export const NOT_TESTED_AGAIN =
  "Survived an earlier run. Tests that cover it have changed since, and no run has tested it against them yet.";

// Stryker copies the reason of a result it reuses and writes its own on one it tests, so this
// one, which no run of Stryker writes, tells the masked results it reused. What follows the
// prefix names the survivor in the report the mask was laid on.
const MASKED = "bounda:known-survivor:";

export interface MaskSurvivorsFunction {
  (report: Report): Report;
}

// Stryker's incremental mode tests a survivor again whenever a test that covers it is new or
// edited, in case it now kills it. Those runs are the longest a mutant has, every covering test
// to the end, and their verdict can only improve. Stryker has no option to leave them out, but it
// reuses a killed mutant while one of its killing tests is unchanged: so each survivor goes in as
// killed by every test that covered it, and comes out reused unless all of them changed.
// `unmaskSurvivors` then gives it back its verdict. Whatever else a change invalidates, Stryker
// still tests.
export const maskSurvivors: MaskSurvivorsFunction = (report) => ({
  ...report,
  files: Object.fromEntries(
    Object.entries(report.files).map(([path, result]): [string, FileResult] => [
      path,
      {
        ...result,
        mutants: result.mutants.map((mutant, index): MutantResult => {
          const { coveredBy = [] } = mutant;
          if (mutant.status !== "Survived" || coveredBy.length === 0) return mutant;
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
});

export interface UnmaskSurvivorsArgs {
  // What Stryker reported of a run on `maskSurvivors(seed)`.
  readonly report: Report;
  // The report the mask was laid on.
  readonly seed: Report;
}

export interface UnmaskSurvivorsFunction {
  (args: UnmaskSurvivorsArgs): Report;
}

const maskedIn = (seed: Report, reason: string): MutantResult => {
  const [index = "", ...path] = reason.slice(MASKED.length).split(":");
  const mutant = seed.files[path.join(":")]?.mutants[Number(index)];
  if (mutant?.status !== "Survived") {
    throw new Error(`The seed holds no survivor for the masked result "${reason}"`);
  }
  return mutant;
};

const sameSource = (one: TestFile | undefined, other: TestFile | undefined): boolean =>
  one?.source !== undefined && one.source === other?.source;

// Every masked result Stryker reused is a survivor again. Stryker lists on it the tests that
// cover it now, which would tell the next run that it survived them all. So it keeps only the
// tests it was in fact run against, those of the seed whose file has not changed, and when
// others cover it now it says so with NOT_TESTED_AGAIN: an incremental run then finds them new
// and tests it.
//
// It throws when a survivor comes back killed with neither the mask's reason nor a duration,
// which Stryker writes on every mutant it tests: Stryker would have stopped copying the reason,
// and every masked survivor would count as killed.
export const unmaskSurvivors: UnmaskSurvivorsFunction = ({ report, seed }) => {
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
    const ranAgainst = keysOf(keysThen, maskedIn(seed, reason).coveredBy);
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
    const survivors = new Set(
      result.mutants
        .filter(({ status, coveredBy = [] }) => status === "Survived" && coveredBy.length > 0)
        .map(mutantKey),
    );
    const lost = now.mutants.find(
      (mutant) =>
        survivors.has(mutantKey(mutant)) &&
        mutant.status === "Killed" &&
        mutant.duration === undefined &&
        !mutant.statusReason?.startsWith(MASKED),
    );
    if (lost !== undefined) {
      throw new Error(
        `Stryker reused a masked survivor of ${path} without the mask's reason: it no longer copies the reason of a result it reuses, and unmaskSurvivors cannot tell the survivors from the mutants it killed`,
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
