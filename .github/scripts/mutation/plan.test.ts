import { describe, expect, it } from "vitest";
import type { SourceFile } from "./files.ts";
import { NOT_TESTED_AGAIN } from "./mask.ts";
import { INITIAL_RUN_MUTANTS, type PlanShardsArgs, planFewestShards, planShards } from "./plan.ts";
import type { MutantResult, Report } from "./report.ts";

// Killed by the test "0", which `kept` holds and `keeping` leaves as it was.
const mutants = (count: number, fields: Partial<MutantResult> = {}): readonly MutantResult[] =>
  Array.from({ length: count }, () => ({
    status: "Killed",
    coveredBy: ["0"],
    killedBy: ["0"],
    ...fields,
  }));

const file = (path: string, source = `// ${path}`): SourceFile => ({ path, source });

const unchanged = (report: Report) => (path: string) => report.testFiles?.[path]?.source;

const kept = { "kept.test.ts": { source: "kept", tests: [{ id: "0", name: "kept" }] } };

// `kept` and a test file edited since the report, which holds the test "1".
const edited = {
  ...kept,
  "edited.test.ts": { source: "before", tests: [{ id: "1", name: "edited" }] },
};

const keeping = (path: string): string | undefined =>
  path === "kept.test.ts" ? "kept" : path === "edited.test.ts" ? "after" : undefined;

// A plan of one shard for the files whose sources changed since the report, which run every one
// of their mutants: its minutes, less those of a shard with nothing to run, are its work.
const work = (results: Report["files"], measured: Report["files"] = {}): number => {
  const report: Report = { files: { ...measured, ...results }, testFiles: kept };
  const args: Omit<PlanShardsArgs, "files"> = {
    report,
    testSource: keeping,
    mode: "incremental",
    shards: 1,
  };
  const idle = planShards({
    ...args,
    files: Object.keys(measured).map((path) => file(path, path)),
  });
  const plan = planShards({
    ...args,
    files: [
      ...Object.keys(measured).map((path) => file(path, path)),
      ...Object.keys(results).map((path) => file(path, "changed")),
    ],
  });
  return (plan[0]?.minutes ?? 0) - (idle[0]?.minutes ?? 0);
};

describe("planShards", () => {
  it("gives every file to exactly one shard", () => {
    const files = ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"].map((path) => file(path));
    const plan = planShards({
      files,
      report: undefined,
      testSource: () => undefined,
      mode: "incremental",
      shards: 3,
    });
    expect(plan).toHaveLength(3);
    expect(plan.flatMap(({ files: paths }) => paths).sort()).toEqual(files.map(({ path }) => path));
  });

  it("spreads files by size when there is no report", () => {
    const files = [
      file("big.ts", "x".repeat(300)),
      file("mid.ts", "x".repeat(200)),
      file("small.ts", "x".repeat(100)),
    ];
    const plan = planShards({
      files,
      report: undefined,
      testSource: () => undefined,
      mode: "incremental",
      shards: 2,
    });
    expect(plan.map(({ files: paths }) => paths)).toEqual([["big.ts"], ["mid.ts", "small.ts"]]);
  });

  it("balances the shards by the time their mutants take, not by their count", () => {
    const report: Report = {
      files: {
        "slow.ts": { source: "old", mutants: mutants(10, { duration: 10_000 }) },
        "fast-1.ts": { source: "old", mutants: mutants(30, { duration: 100 }) },
        "fast-2.ts": { source: "old", mutants: mutants(30, { duration: 100 }) },
        "fast-3.ts": { source: "old", mutants: mutants(30, { duration: 100 }) },
      },
    };
    const plan = planShards({
      files: ["slow.ts", "fast-1.ts", "fast-2.ts", "fast-3.ts"].map((path) => file(path, "new")),
      report,
      testSource: () => undefined,
      mode: "incremental",
      shards: 2,
    });
    expect(plan.map(({ files: paths }) => paths)).toEqual([
      ["slow.ts"],
      ["fast-1.ts", "fast-2.ts", "fast-3.ts"],
    ]);
    expect(plan.map(({ mutants: count }) => count)).toEqual([10, 90]);
    expect(plan[0]?.minutes).toBeGreaterThan(plan[1]?.minutes ?? Number.POSITIVE_INFINITY);
  });

  it("predicts minutes that grow with the time the mutants take", () => {
    const one = work({ "a.ts": { source: "old", mutants: mutants(10, { duration: 60_000 }) } });
    const two = work({ "a.ts": { source: "old", mutants: mutants(10, { duration: 120_000 }) } });
    const three = work({ "a.ts": { source: "old", mutants: mutants(10, { duration: 180_000 }) } });
    expect(one).toBeGreaterThan(0);
    expect(three - two).toBeCloseTo(two - one);
    expect(two).toBeGreaterThan(one);
  });

  it("weighs a changed file by all its mutants and an unchanged one by almost nothing", () => {
    const report: Report = {
      files: {
        "changed.ts": { source: "old", mutants: mutants(10) },
        "same-1.ts": { source: "same-1", mutants: mutants(10) },
        "same-2.ts": { source: "same-2", mutants: mutants(10) },
      },
      testFiles: { "a.test.ts": { source: "test", tests: [{ id: "0", name: "a" }] } },
    };
    const plan = planShards({
      files: [file("changed.ts", "new"), file("same-1.ts", "same-1"), file("same-2.ts", "same-2")],
      report,
      testSource: unchanged(report),
      mode: "incremental",
      shards: 2,
    });
    expect(plan.map(({ files: paths }) => paths)).toEqual([
      ["changed.ts"],
      ["same-1.ts", "same-2.ts"],
    ]);
    expect(plan.map(({ mutants: count }) => count)).toEqual([10, 0]);
    expect(plan[0]?.minutes).toBeGreaterThan(plan[1]?.minutes ?? Number.POSITIVE_INFINITY);
  });

  it("counts, of a changed file, the mutants whose code the change reaches", () => {
    const on = (start: number, end = start): Partial<MutantResult> => ({
      location: { start: { line: start, column: 1 }, end: { line: end, column: 9 } },
      duration: 100,
    });
    const report: Report = {
      files: {
        "a.ts": {
          source: "one\ntwo\nthree\nfour\nfive",
          mutants: [
            ...mutants(1, on(1)),
            ...mutants(2, on(3)),
            ...mutants(4, on(4)),
            ...mutants(8, on(1, 5)),
            ...mutants(16, on(5)),
          ],
        },
      },
      testFiles: kept,
    };
    const planned = (source: string): number | undefined =>
      planShards({
        files: [file("a.ts", source)],
        report,
        testSource: keeping,
        mode: "regressions",
        shards: 1,
      })[0]?.mutants;
    expect(planned("one\ntwo\nthree\nfour\nfive")).toBe(0);
    // The line edited, the one after it, which Stryker's diff may reach into, and what spans both.
    expect(planned("one\ntwo\nTHREE\nfour\nfive")).toBe(14);
    // Removed, the line takes its mutants along.
    expect(planned("one\ntwo\nfour\nfive")).toBe(12);
    // Edited to two thirds of its characters, newline included, it keeps two thirds of them.
    expect(planned("one\ntwo\nthr\nfour\nfive")).toBeCloseTo(12 + 4 / 3);
  });

  it("counts the code a change adds at the report's mutants per character", () => {
    const before = `${"x".repeat(98)}\n\n`;
    const after = `${before}${"y".repeat(49)}\n`;
    const report: Report = {
      files: {
        "a.ts": {
          source: before,
          mutants: mutants(10, {
            location: { start: { line: 1, column: 1 }, end: { line: 1, column: 9 } },
            duration: 6000,
          }),
        },
      },
      testFiles: kept,
    };
    const planned = (source: string) =>
      planShards({
        files: [file("a.ts", source)],
        report,
        testSource: keeping,
        mode: "regressions",
        shards: 1,
      })[0];
    // Ten mutants in the file's 150 characters, 50 of them new.
    expect(planned(after)?.mutants).toBeCloseTo((50 * 10) / 150);
    // Each at the pace of the file's own mutants, six seconds.
    expect((planned(after)?.minutes ?? 0) - (planned(before)?.minutes ?? 0)).toBeGreaterThan(0.1);
  });

  it("counts a killed mutant none of whose killing tests is left as it was", () => {
    const report: Report = {
      files: {
        "a.ts": {
          source: "a",
          mutants: [
            ...mutants(3, { coveredBy: ["0", "1"], killedBy: ["1"] }),
            ...mutants(2, { coveredBy: ["0", "1"], killedBy: ["0", "1"] }),
            ...mutants(4, { coveredBy: ["0", "1"], killedBy: [] }),
          ],
        },
      },
      testFiles: edited,
    };
    const plan = planShards({
      files: [file("a.ts", "a")],
      report,
      testSource: keeping,
      mode: "incremental",
      shards: 1,
    });
    expect(plan[0]?.mutants).toBe(7);
  });

  it("counts any other mutant a test of a changed file covers", () => {
    const report: Report = {
      files: {
        "a.ts": {
          source: "a",
          mutants: [
            ...mutants(3, { status: "Timeout", coveredBy: ["0", "1"], killedBy: [] }),
            ...mutants(2, { status: "Survived", coveredBy: ["1"], killedBy: [] }),
            ...mutants(5, { status: "Survived", coveredBy: ["0"], killedBy: [] }),
            ...mutants(5, { status: "Timeout", coveredBy: ["0"], killedBy: [] }),
          ],
        },
      },
      testFiles: edited,
    };
    const plan = planShards({
      files: [file("a.ts", "a")],
      report,
      testSource: keeping,
      mode: "incremental",
      shards: 1,
    });
    expect(plan[0]?.mutants).toBe(5);
  });

  it("counts a survivor an earlier run left untested against the tests changed since", () => {
    const report: Report = {
      files: {
        "a.ts": {
          source: "a",
          mutants: [
            ...mutants(2, { status: "Survived", killedBy: [], statusReason: NOT_TESTED_AGAIN }),
            ...mutants(3, { status: "Survived", killedBy: [] }),
          ],
        },
      },
      testFiles: kept,
    };
    const args = { files: [file("a.ts", "a")], report, testSource: keeping, shards: 1 };
    expect(planShards({ ...args, mode: "incremental" })[0]?.mutants).toBe(2);
    expect(planShards({ ...args, mode: "regressions" })[0]?.mutants).toBe(0);
  });

  it("leaves to the mask, under regressions, a survivor a test left as it was still covers", () => {
    const report: Report = {
      files: {
        "same.ts": {
          source: "same",
          mutants: [
            ...mutants(4, { status: "Survived", coveredBy: ["0", "1"], killedBy: [] }),
            ...mutants(2, { status: "Survived", coveredBy: ["1"], killedBy: [] }),
            ...mutants(1, { killedBy: ["1"] }),
          ],
        },
        "changed.ts": {
          source: "old",
          mutants: [
            ...mutants(8, { status: "Survived", coveredBy: ["0", "1"], killedBy: [] }),
            ...mutants(1),
          ],
        },
      },
      testFiles: edited,
    };
    const args = {
      files: [file("same.ts", "same"), file("changed.ts", "new")],
      report,
      testSource: keeping,
      shards: 1,
    };
    // The mask holds for the four survivors of `same.ts` a test left as it was covers; the
    // survivors of `changed.ts` are new mutants to Stryker, mask or not.
    expect(planShards({ ...args, mode: "regressions" })[0]?.mutants).toBe(12);
    expect(planShards({ ...args, mode: "incremental" })[0]?.mutants).toBe(16);
  });

  it("runs every mutant under full, whatever the report holds", () => {
    const report: Report = {
      files: {
        "a.ts": {
          source: "a",
          mutants: [
            ...mutants(5),
            ...mutants(2, { status: "Survived", killedBy: [] }),
            ...mutants(3, { status: "Ignored" }),
            ...mutants(1, { status: "NoCoverage", coveredBy: [], killedBy: [] }),
          ],
        },
      },
      testFiles: kept,
    };
    const args = { files: [file("a.ts", "a")], report, testSource: keeping, shards: 1 };
    expect(planShards({ ...args, mode: "full" })[0]?.mutants).toBe(7);
    expect(planShards({ ...args, mode: "incremental" })[0]?.mutants).toBe(0);
  });

  it("treats a removed test file as changed", () => {
    const report: Report = {
      files: { "a.ts": { source: "a", mutants: mutants(4, { coveredBy: ["0"] }) } },
      testFiles: { "gone.test.ts": { source: "gone", tests: [{ id: "0", name: "gone" }] } },
    };
    const plan = planShards({
      files: [file("a.ts", "a")],
      report,
      testSource: () => undefined,
      mode: "incremental",
      shards: 1,
    });
    expect(plan[0]?.mutants).toBe(4);
  });

  it("leaves out the mutants Stryker does not run", () => {
    expect(
      work({
        "a.ts": {
          source: "old",
          mutants: [
            ...mutants(4, { status: "Ignored", duration: 60_000 }),
            ...mutants(4, { status: "NoCoverage", coveredBy: [], duration: 60_000 }),
          ],
        },
      }),
    ).toBe(0);
  });

  it("estimates a mutant without a duration from the tests it ran, at the report's pace", () => {
    const measured = {
      "m.ts": { source: "m.ts", mutants: mutants(1, { duration: 1000, testsCompleted: 10 }) },
    };
    expect(
      work({ "a.ts": { source: "old", mutants: mutants(1, { testsCompleted: 20 }) } }, measured),
    ).toBeCloseTo(
      work({ "a.ts": { source: "old", mutants: mutants(1, { duration: 2000 }) } }, measured),
    );
  });

  it("leans toward the pace of the file's own measured mutants", () => {
    const measured = {
      "m.ts": {
        source: "m.ts",
        mutants: mutants(1, { duration: 50_000, testsCompleted: 1000 }),
      },
    };
    const slow = mutants(1, { duration: 200_000, testsCompleted: 1000 });
    const withOther = (other: MutantResult): number =>
      work({ "a.ts": { source: "old", mutants: [...slow, other] } }, measured);
    const estimated = withOther({ status: "Killed", testsCompleted: 10 });
    expect(estimated).toBeGreaterThan(withOther({ status: "Killed", duration: 10 * 125 }));
    expect(estimated).toBeLessThan(withOther({ status: "Killed", duration: 10 * 200 }));
  });

  it("estimates a mutant with neither from the mean duration of its status", () => {
    const measured = {
      "m.ts": {
        source: "m.ts",
        mutants: [
          ...mutants(1, { status: "Timeout", duration: 30_000 }),
          ...mutants(1, { status: "Timeout", duration: 50_000 }),
          ...mutants(1, { duration: 100 }),
        ],
      },
    };
    expect(
      work({ "a.ts": { source: "old", mutants: mutants(1, { status: "Timeout" }) } }, measured),
    ).toBeCloseTo(
      work({ "a.ts": { source: "old", mutants: mutants(1, { duration: 40_000 }) } }, measured),
    );
  });

  it("estimates a file the report lacks from the report's mutants per character", () => {
    const report: Report = {
      files: { "known.ts": { source: "x".repeat(100), mutants: mutants(10) } },
      testFiles: kept,
    };
    const plan = planShards({
      files: [file("known.ts", "x".repeat(100)), file("new.ts", "x".repeat(50))],
      report,
      testSource: keeping,
      mode: "incremental",
      shards: 1,
    });
    expect(plan[0]?.mutants).toBeCloseTo(5);
  });

  it("holds every mutant of a file for its initial run, those Stryker never runs included", () => {
    const report: Report = {
      files: {
        "known.ts": {
          source: "x".repeat(100),
          mutants: [...mutants(6), ...mutants(4, { status: "Ignored" })],
        },
      },
      testFiles: kept,
    };
    const [plan] = planShards({
      files: [file("known.ts", "x".repeat(100)), file("new.ts", "x".repeat(50))],
      report,
      testSource: keeping,
      mode: "incremental",
      shards: 1,
    });
    // Ten in the file the report holds, and a file it lacks at its ten per hundred characters.
    expect(plan?.instrumented).toBeCloseTo(10 + 5);
    expect(plan?.mutants).toBeCloseTo(3);
  });

  it("holds, for the code a change adds, the report's mutants per character", () => {
    const before = `${"x".repeat(98)}\n\n`;
    const report: Report = {
      files: {
        "a.ts": {
          source: before,
          mutants: mutants(10, {
            location: { start: { line: 1, column: 1 }, end: { line: 1, column: 9 } },
          }),
        },
      },
      testFiles: kept,
    };
    const [plan] = planShards({
      files: [file("a.ts", `${before}${"y".repeat(49)}\n`)],
      report,
      testSource: keeping,
      mode: "regressions",
      shards: 1,
    });
    expect(plan?.instrumented).toBeCloseTo(10 + (50 * 10) / 150);
  });

  it("holds a mutant every sixty characters where there is no report", () => {
    const [plan] = planShards({
      files: [file("a.ts", "x".repeat(600))],
      report: undefined,
      testSource: () => undefined,
      mode: "incremental",
      shards: 1,
    });
    expect(plan?.instrumented).toBeCloseTo(10);
  });

  it("estimates the code a change moves into a file the report lacks at the pace it had", () => {
    const slow = {
      location: { start: { line: 2, column: 1 }, end: { line: 2, column: 9 } },
      duration: 6000,
    };
    const whole = `keep\n${"x".repeat(99)}\n`;
    const report: Report = {
      files: {
        "from.ts": { source: whole, mutants: mutants(10, slow) },
        "fast.ts": { source: "fast", mutants: mutants(90, { duration: 100 }) },
      },
      testFiles: kept,
    };
    const planned = (files: readonly SourceFile[]) =>
      planShards({ files, report, testSource: keeping, mode: "regressions", shards: 1 })[0];
    // The minutes each mutant adds to a plan that takes `more` beside `files`.
    const pace = (files: readonly SourceFile[], more: readonly SourceFile[]): number => {
      const without = planned(files);
      const beside = planned([...files, ...more]);
      return (
        ((beside?.minutes ?? 0) - (without?.minutes ?? 0)) /
        ((beside?.mutants ?? 0) - (without?.mutants ?? 0))
      );
    };
    const same = [file("from.ts", whole), file("fast.ts", "fast")];
    const shorter = [file("from.ts", "keep\n"), file("fast.ts", "fast")];
    // The pace of the mutants of `from.ts`, its slow line edited.
    const taken = pace([file("fast.ts", "fast")], [file("from.ts", `keep\n${"y".repeat(99)}\n`)]);
    const fresh = pace(same, [file("to.ts", "x".repeat(100))]);
    expect(taken).toBeGreaterThan(fresh);
    // As many characters as `from.ts` lost, then twice as many: half of them new.
    expect(pace(shorter, [file("to.ts", "x".repeat(100))])).toBeCloseTo(taken);
    expect(pace(shorter, [file("to.ts", "x".repeat(200))])).toBeCloseTo((taken + fresh) / 2);
    // `from.ts` removed, all it held went elsewhere.
    expect(pace([file("fast.ts", "fast")], [file("to.ts", "x".repeat(whole.length))])).toBeCloseTo(
      taken,
    );
  });

  it("charges a file nothing for the code a change moved out of it", () => {
    const report: Report = {
      files: {
        "from.ts": {
          source: `keep\n${"x".repeat(99)}\n`,
          mutants: mutants(10, {
            location: { start: { line: 2, column: 1 }, end: { line: 2, column: 9 } },
          }),
        },
      },
      testFiles: kept,
    };
    const plan = planShards({
      files: [file("from.ts", "keep\n")],
      report,
      testSource: keeping,
      mode: "regressions",
      shards: 1,
    });
    expect(plan[0]?.mutants).toBe(0);
  });

  it("estimates moved code at the pace it had in the base report", () => {
    const slow = {
      location: { start: { line: 2, column: 1 }, end: { line: 2, column: 9 } },
      duration: 6000,
    };
    const fast = { "fast.ts": { source: "fast", mutants: mutants(90, { duration: 100 }) } };
    const base: Report = {
      files: {
        "from.ts": { source: `keep\n${"x".repeat(99)}\n`, mutants: mutants(10, slow) },
        ...fast,
      },
      testFiles: kept,
    };
    // A run of the change already tested `from.ts` as it left it, but not where its code went.
    const report: Report = {
      files: { "from.ts": { source: "keep\n", mutants: [] }, ...fast },
      testFiles: kept,
    };
    const files = [
      file("from.ts", "keep\n"),
      file("fast.ts", "fast"),
      file("to.ts", "x".repeat(100)),
    ];
    const minutes = (from: Report | undefined): number =>
      planShards({
        files,
        report,
        base: from,
        testSource: keeping,
        mode: "regressions",
        shards: 1,
      })[0]?.minutes ?? 0;
    expect(minutes(base)).toBeGreaterThan(minutes(undefined));
  });

  it("weighs a file the report holds with no mutant at nothing", () => {
    const report: Report = {
      files: {
        "types.ts": { source: "x".repeat(4000), mutants: [] },
        "a.ts": { source: "a", mutants: mutants(10) },
        "b.ts": { source: "b", mutants: mutants(10) },
      },
      testFiles: kept,
    };
    const plan = planShards({
      files: [file("types.ts", "x".repeat(4000)), file("a.ts", "a"), file("b.ts", "b")],
      report,
      testSource: keeping,
      mode: "incremental",
      shards: 2,
    });
    expect(plan.map(({ files: paths }) => paths)).toEqual([["a.ts", "types.ts"], ["b.ts"]]);
    expect(plan.map(({ mutants: count }) => count)).toEqual([0, 0]);
  });

  it("gives no shard only files without mutants while files with them are as many as shards", () => {
    const empty = ["e-1.ts", "e-2.ts", "e-3.ts", "e-4.ts"];
    const report: Report = {
      files: {
        ...Object.fromEntries(empty.map((path) => [path, { source: path, mutants: [] }])),
        "a.ts": { source: "old", mutants: mutants(10, { duration: 1000 }) },
        "b.ts": { source: "b.ts", mutants: mutants(2) },
        "c.ts": { source: "c.ts", mutants: mutants(1) },
      },
      testFiles: kept,
    };
    const plan = planShards({
      files: [...empty, "a.ts", "b.ts", "c.ts"].map((path) =>
        file(path, path === "a.ts" ? "new" : path),
      ),
      report,
      testSource: keeping,
      mode: "incremental",
      shards: 3,
    });
    for (const { files: paths } of plan) {
      expect(paths.some((path) => !empty.includes(path))).toBe(true);
    }
  });

  it("plans the same way for the same input, whatever the files' order", () => {
    const files = ["c.ts", "a.ts", "b.ts", "d.ts"].map((path) => file(path));
    const args = {
      report: undefined,
      testSource: () => undefined,
      mode: "incremental" as const,
      shards: 2,
    };
    expect(planShards({ ...args, files })).toEqual(
      planShards({ ...args, files: [...files].reverse() }),
    );
  });
});

describe("planFewestShards", () => {
  // Files whose sources changed, each running `count` mutants of ten seconds.
  const changed = (counts: Readonly<Record<string, number>>) => ({
    files: Object.keys(counts).map((path) => file(path, "new")),
    report: {
      files: Object.fromEntries(
        Object.entries(counts).map(([path, count]) => [
          path,
          { source: "old", mutants: mutants(count, { duration: 10_000 }) },
        ]),
      ),
    },
    testSource: () => undefined,
    mode: "incremental" as const,
  });
  const even = changed({ "a.ts": 100, "b.ts": 100, "c.ts": 100, "d.ts": 100 });
  const slowest = (plan: readonly { readonly minutes: number }[]): number =>
    Math.max(...plan.map(({ minutes }) => minutes));

  it("takes one shard when the whole run fits the target", () => {
    expect(planFewestShards({ ...even, maxShards: 8, targetMinutes: 60 })).toHaveLength(1);
  });

  it("takes the fewest shards whose slowest fits the target", () => {
    const two = slowest(planShards({ ...even, shards: 2 }));
    const four = slowest(planShards({ ...even, shards: 4 }));
    expect(planFewestShards({ ...even, maxShards: 8, targetMinutes: two })).toHaveLength(2);
    expect(planFewestShards({ ...even, maxShards: 8, targetMinutes: four })).toHaveLength(4);
  });

  it("takes no more than the most shards allowed", () => {
    expect(planFewestShards({ ...even, maxShards: 3, targetMinutes: 0 })).toHaveLength(3);
  });

  it("stops adding shards once a file over the target stands alone", () => {
    const rest = { "a.ts": 10, "b.ts": 10, "c.ts": 10 };
    const plan = planFewestShards({
      ...changed({ "big.ts": 400, ...rest }),
      maxShards: 8,
      targetMinutes: slowest(planShards({ ...changed(rest), shards: 1 })),
    });
    expect(plan.map(({ files }) => files)).toEqual([["big.ts"], ["a.ts", "b.ts", "c.ts"]]);
  });

  // The minutes of a shard that runs `count` of those mutants.
  const minutesFor = (count: number): number =>
    slowest(planShards({ ...changed({ "a.ts": count }), shards: 1 }));

  it("shares a file over the target out between shards where the runner can", () => {
    const plan = planFewestShards({
      ...changed({ "big.ts": 400, "a.ts": 100 }),
      maxShards: 8,
      targetMinutes: minutesFor(100),
      splits: true,
    });
    expect(plan).toHaveLength(5);
    expect(slowest(plan)).toBeCloseTo(minutesFor(100));
    expect(plan.flatMap(({ parts }) => Object.values(parts))).toEqual(
      [0, 1, 2, 3].map((index) => ({ index, of: 4 })),
    );
    // Every part's initial run instruments the whole file.
    expect(
      plan
        .filter(({ parts }) => parts["big.ts"] !== undefined)
        .map(({ instrumented }) => instrumented),
    ).toEqual([400, 400, 400, 400]);
    expect(plan.flatMap(({ files }) => files).filter((path) => path === "a.ts")).toHaveLength(1);
  });

  it("keeps whole a file within the target", () => {
    const plan = planFewestShards({
      ...even,
      maxShards: 8,
      targetMinutes: minutesFor(100),
      splits: true,
    });
    expect(plan.map(({ files }) => files)).toEqual([["a.ts"], ["b.ts"], ["c.ts"], ["d.ts"]]);
    expect(plan.map(({ parts }) => parts)).toEqual([{}, {}, {}, {}]);
  });

  it("gives no shard two parts of a file, however few the shards", () => {
    const plan = planFewestShards({
      ...changed({ "big.ts": 400, "a.ts": 300 }),
      maxShards: 3,
      targetMinutes: minutesFor(50),
      splits: true,
    });
    expect(plan.map(({ files }) => files)).toEqual(
      Array.from({ length: 3 }, () => ["a.ts", "big.ts"]),
    );
    for (const path of ["a.ts", "big.ts"]) {
      expect(plan.map(({ parts }) => parts[path]?.index).sort()).toEqual([0, 1, 2]);
    }
  });

  it("takes no more shards for a file of too few mutants to share", () => {
    const plan = planFewestShards({
      ...changed({ "one.ts": 9 }),
      maxShards: 8,
      targetMinutes: 0,
      splits: true,
    });
    expect(plan.map(({ files }) => files)).toEqual([["one.ts"]]);
  });

  it("shares no file out into parts that work for less than their setup takes", () => {
    const pace = { setupMinutes: 9, factor: 1 };
    const small = { ...changed({ "small.ts": 50 }), maxShards: 8, targetMinutes: 8, splits: true };
    expect(planFewestShards({ ...small, pace })).toHaveLength(1);
    const large = planFewestShards({ ...small, ...changed({ "large.ts": 500 }), pace });
    expect(large.length).toBeGreaterThan(1);
    expect(large.length).toBeLessThan(8);
    for (const { minutes } of large) expect(minutes).toBeGreaterThan(2 * pace.setupMinutes - 3);
  });

  it("keeps the shards beside a file over the target within the target", () => {
    const plan = planFewestShards({
      ...changed({ "big.ts": 400, "a.ts": 100, "b.ts": 100, "c.ts": 100, "d.ts": 100 }),
      maxShards: 8,
      targetMinutes: slowest(planShards({ ...changed({ "a.ts": 100, "b.ts": 100 }), shards: 1 })),
    });
    expect(plan.map(({ files }) => files)).toEqual([
      ["big.ts"],
      ["a.ts", "c.ts"],
      ["b.ts", "d.ts"],
    ]);
  });

  it("takes no shard for the files with nothing to run beside a file over the target", () => {
    const report: Report = {
      files: {
        "big.ts": { source: "old", mutants: mutants(400, { duration: 10_000 }) },
        "same-1.ts": { source: "same-1", mutants: mutants(100, { duration: 10_000 }) },
        "same-2.ts": { source: "same-2", mutants: mutants(100, { duration: 10_000 }) },
      },
      testFiles: kept,
    };
    const plan = planFewestShards({
      files: [file("big.ts", "new"), file("same-1.ts", "same-1"), file("same-2.ts", "same-2")],
      report,
      testSource: keeping,
      mode: "incremental",
      maxShards: 8,
      targetMinutes: 1,
    });
    expect(plan.map(({ files }) => files)).toEqual([["big.ts", "same-1.ts", "same-2.ts"]]);
  });

  // Files as the report left them, with nothing to run again, each holding `count` mutants.
  const held = (counts: Readonly<Record<string, number>>) => ({
    files: Object.keys(counts).map((path) => file(path, path)),
    report: {
      files: Object.fromEntries(
        Object.entries(counts).map(([path, count]) => [
          path,
          { source: path, mutants: mutants(count) },
        ]),
      ),
      testFiles: kept,
    },
    testSource: keeping,
    mode: "incremental" as const,
  });
  const half = INITIAL_RUN_MUTANTS / 2;

  it("takes enough shards that no initial run holds more mutants than it fits, with nothing to run", () => {
    const whole = held({ "a.ts": half, "b.ts": half, "c.ts": half, "d.ts": half });
    const plan = planFewestShards({ ...whole, maxShards: 8, targetMinutes: 60 });
    expect(plan.map(({ instrumented }) => instrumented)).toEqual([
      INITIAL_RUN_MUTANTS,
      INITIAL_RUN_MUTANTS,
    ]);
    expect(plan.map(({ mutants: runs }) => runs)).toEqual([0, 0]);
    // One mutant more than two initial runs fit takes a third.
    const over = held({ "a.ts": half, "b.ts": half, "c.ts": half, "d.ts": half, "e.ts": 1 });
    expect(planFewestShards({ ...over, maxShards: 8, targetMinutes: 60 })).toHaveLength(3);
    expect(planFewestShards({ ...over, maxShards: 2, targetMinutes: 60 })).toHaveLength(2);
  });

  it("fills the shard of a file over the target with files that run nothing, as far as its initial run fits", () => {
    const { files, report } = held({
      "a.ts": half,
      "b.ts": half,
      "c.ts": half,
      "d.ts": half - 400,
    });
    const plan = planFewestShards({
      files: [file("big.ts", "new"), ...files],
      report: {
        ...report,
        files: {
          ...report.files,
          "big.ts": { source: "old", mutants: mutants(400, { duration: 10_000 }) },
        },
      },
      testSource: keeping,
      mode: "incremental",
      maxShards: 8,
      targetMinutes: 1,
    });
    expect(plan.map(({ files: paths }) => paths)).toEqual([
      ["big.ts", "c.ts", "d.ts"],
      ["a.ts", "b.ts"],
    ]);
    expect(plan.map(({ instrumented }) => instrumented)).toEqual([
      INITIAL_RUN_MUTANTS,
      INITIAL_RUN_MUTANTS,
    ]);
  });

  it("leaves alone in its shard a file that holds more mutants than an initial run fits", () => {
    const alone = held({ "huge.ts": INITIAL_RUN_MUTANTS + 1 });
    expect(planFewestShards({ ...alone, maxShards: 8, targetMinutes: 60 })).toHaveLength(1);
    const beside = held({ "huge.ts": INITIAL_RUN_MUTANTS + 1, "a.ts": 1 });
    expect(
      planFewestShards({ ...beside, maxShards: 8, targetMinutes: 60 }).map(({ files }) => files),
    ).toEqual([["huge.ts"], ["a.ts"]]);
  });
});
