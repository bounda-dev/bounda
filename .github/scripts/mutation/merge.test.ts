import { describe, expect, it } from "vitest";
import type { SourceFile } from "./files.ts";
import { mergeReports, type ShardReport } from "./merge.ts";
import { inPart } from "./part.ts";
import type { MutantResult, Report } from "./report.ts";

const tests = {
  "a.test.ts": {
    source: "a",
    tests: [
      { id: "0", name: "first", location: { start: { line: 1, column: 1 } } },
      { id: "1", name: "second", location: { start: { line: 5, column: 1 } } },
    ],
  },
};

// The same tests as `tests`, numbered the other way round, as another shard may.
const renumbered = {
  "a.test.ts": {
    source: "a",
    tests: [
      { id: "7", name: "second", location: { start: { line: 5, column: 1 } } },
      { id: "9", name: "first", location: { start: { line: 1, column: 1 } } },
    ],
  },
};

// The test files as they are now: `a.test.ts` as `tests` holds it, `b.test.ts` edited.
const testSource = (path: string): string | undefined =>
  path === "a.test.ts" ? "a" : path === "b.test.ts" ? "after" : undefined;

const sources = (...paths: readonly string[]): readonly SourceFile[] =>
  paths.map((path) => ({ path, source: path }));

const shardOne: Report = {
  schemaVersion: "1.0",
  files: {
    "one.ts": {
      source: "one",
      mutants: [{ status: "Killed", coveredBy: ["0", "1"], killedBy: ["1"] }],
    },
    "two.ts": { source: "stale", mutants: [{ status: "Survived", coveredBy: ["0"] }] },
  },
  testFiles: tests,
};

const shardTwo: Report = {
  schemaVersion: "1.0",
  files: {
    "one.ts": { source: "stale", mutants: [{ status: "Survived", coveredBy: ["9"] }] },
    "two.ts": {
      source: "two",
      mutants: [{ status: "Killed", coveredBy: ["7", "9"], killedBy: ["9"] }],
    },
  },
  testFiles: renumbered,
};

describe("mergeReports", () => {
  it("takes each file from the shard that mutated it", () => {
    const merged = mergeReports({
      shards: [
        { report: shardOne, files: new Set(["one.ts"]) },
        { report: shardTwo, files: new Set(["two.ts"]) },
      ],
      previous: undefined,
      keep: sources("one.ts", "two.ts"),
      testSource,
    });
    expect(merged.files["one.ts"]?.source).toBe("one");
    expect(merged.files["two.ts"]?.source).toBe("two");
    expect(merged.schemaVersion).toBe("1.0");
  });

  it("maps every shard's test ids onto one numbering", () => {
    const merged = mergeReports({
      shards: [
        { report: shardOne, files: new Set(["one.ts"]) },
        { report: shardTwo, files: new Set(["two.ts"]) },
      ],
      previous: undefined,
      keep: sources("one.ts", "two.ts"),
      testSource,
    });
    const nameOf = new Map(
      merged.testFiles?.["a.test.ts"]?.tests.map(({ id, name }) => [id, name]),
    );
    const names = (ids: readonly string[] | undefined) => ids?.map((id) => nameOf.get(id));
    expect(names(merged.files["one.ts"]?.mutants[0]?.killedBy)).toEqual(["second"]);
    expect(names(merged.files["two.ts"]?.mutants[0]?.killedBy)).toEqual(["first"]);
    expect(names(merged.files["two.ts"]?.mutants[0]?.coveredBy)).toEqual(["second", "first"]);
  });

  it("takes from the previous report the files of a shard that left no report", () => {
    const previous: Report = {
      files: { "two.ts": { source: "previous", mutants: [{ status: "Killed", killedBy: ["9"] }] } },
      testFiles: renumbered,
    };
    const merged = mergeReports({
      shards: [{ report: shardOne, files: new Set(["one.ts"]) }],
      previous,
      keep: sources("one.ts", "two.ts"),
      testSource,
    });
    expect(merged.files["two.ts"]?.source).toBe("previous");
    const first = merged.testFiles?.["a.test.ts"]?.tests.find(({ name }) => name === "first");
    expect(merged.files["two.ts"]?.mutants[0]?.killedBy).toEqual([first?.id]);
  });

  it("keeps the duration of a mutant a shard reused from the previous report", () => {
    const at = (line: number) => ({ start: { line, column: 1 }, end: { line, column: 5 } });
    const mutant = { status: "Killed", mutatorName: "BooleanLiteral", replacement: "false" };
    const previous: Report = {
      files: {
        "one.ts": {
          source: "one",
          mutants: [
            { ...mutant, location: at(1), duration: 300 },
            { ...mutant, location: at(2), duration: 400 },
            { ...mutant, location: at(3), duration: 500 },
          ],
        },
      },
    };
    const merged = mergeReports({
      shards: [
        {
          report: {
            files: {
              "one.ts": {
                source: "one",
                mutants: [
                  { ...mutant, location: at(1) },
                  { ...mutant, location: at(2), duration: 700 },
                  { ...mutant, location: at(4) },
                ],
              },
            },
          },
          files: new Set(["one.ts"]),
        },
      ],
      previous,
      keep: sources("one.ts"),
      testSource,
    });
    expect(merged.files["one.ts"]?.mutants.map(({ duration }) => duration)).toEqual([
      300,
      700,
      undefined,
    ]);
  });

  it("keeps with no mutant a file the shard that mutated it has no result for", () => {
    const merged = mergeReports({
      shards: [{ report: shardOne, files: new Set(["one.ts", "three.ts"]) }],
      previous: {
        files: { "three.ts": { source: "old", mutants: [{ status: "Survived" }] } },
      },
      keep: sources("one.ts", "three.ts"),
      testSource,
    });
    expect(Object.keys(merged.files)).toEqual(["one.ts", "three.ts"]);
    expect(merged.files["three.ts"]).toEqual({
      language: "typescript",
      source: "three.ts",
      mutants: [],
    });
  });

  it("leaves out a file no shard mutated and the previous report lacks", () => {
    const merged = mergeReports({
      shards: [{ report: shardOne, files: new Set(["one.ts"]) }],
      previous: undefined,
      keep: sources("one.ts", "three.ts"),
      testSource,
    });
    expect(Object.keys(merged.files)).toEqual(["one.ts"]);
  });

  it("drops files the package no longer mutates and ids of tests that are gone", () => {
    const merged = mergeReports({
      shards: [
        {
          report: {
            ...shardOne,
            testFiles: {
              "a.test.ts": { source: "a", tests: tests["a.test.ts"].tests.slice(0, 1) },
            },
          },
          files: new Set(["one.ts", "two.ts"]),
        },
      ],
      previous: undefined,
      keep: sources("one.ts"),
      testSource,
    });
    expect(Object.keys(merged.files)).toEqual(["one.ts"]);
    expect(merged.files["one.ts"]?.mutants[0]?.killedBy).toEqual([]);
  });

  it("keeps every test any shard lists, as each leaves out new ones that cover none of its mutants", () => {
    const merged = mergeReports({
      shards: [
        {
          report: {
            ...shardOne,
            testFiles: {
              "a.test.ts": { source: "a", tests: tests["a.test.ts"].tests.slice(0, 1) },
            },
          },
          files: new Set(["one.ts"]),
        },
        { report: shardTwo, files: new Set(["two.ts"]) },
      ],
      previous: undefined,
      keep: sources("one.ts", "two.ts"),
      testSource,
    });
    const listed = merged.testFiles?.["a.test.ts"]?.tests ?? [];
    expect(listed.map(({ name }) => name).sort()).toEqual(["first", "second"]);
    expect(new Set(listed.map(({ id }) => id)).size).toBe(2);
    const nameOf = new Map(listed.map(({ id, name }) => [id, name]));
    const coveredBy = merged.files["two.ts"]?.mutants[0]?.coveredBy;
    expect(coveredBy?.map((id) => nameOf.get(id))).toEqual(["second", "first"]);
  });

  it("knows a test without a location as the one that starts the file, as Stryker writes it either way", () => {
    const unplaced = {
      "a.test.ts": {
        source: "a",
        tests: renumbered["a.test.ts"].tests.map(({ id, name, location }) =>
          name === "first" ? { id, name } : { id, name, location },
        ),
      },
    };
    const merged = mergeReports({
      shards: [
        { report: shardOne, files: new Set(["one.ts"]) },
        { report: { ...shardTwo, testFiles: unplaced }, files: new Set(["two.ts"]) },
      ],
      previous: undefined,
      keep: sources("one.ts", "two.ts"),
      testSource,
    });
    const listed = merged.testFiles?.["a.test.ts"]?.tests ?? [];
    expect(listed.map(({ name }) => name)).toEqual(["first", "second"]);
    const nameOf = new Map(listed.map(({ id, name }) => [id, name]));
    const killedBy = merged.files["two.ts"]?.mutants[0]?.killedBy;
    expect(killedBy?.map((id) => nameOf.get(id))).toEqual(["first"]);
  });

  it("keeps the tests of the previous report no shard ran, while their file is as it was", () => {
    const previous: Report = {
      files: {
        "two.ts": {
          source: "two",
          mutants: [{ status: "Killed", coveredBy: ["0", "1", "2"], killedBy: ["1", "2"] }],
        },
      },
      testFiles: {
        "a.test.ts": { source: "a", tests: [{ id: "0", name: "first" }] },
        "only-two.test.ts": { source: "same", tests: [{ id: "1", name: "kills two" }] },
        "gone.test.ts": { source: "gone", tests: [{ id: "2", name: "killed two" }] },
      },
    };
    // The shard that mutated `one.ts` ran only the tests that reach it.
    const shard: Report = {
      files: { "one.ts": { source: "one", mutants: [] } },
      testFiles: { "a.test.ts": { source: "a", tests: [{ id: "5", name: "first" }] } },
    };
    const merged = mergeReports({
      shards: [{ report: shard, files: new Set(["one.ts"]) }],
      previous,
      keep: sources("one.ts", "two.ts"),
      testSource: (path) => (path === "only-two.test.ts" ? "same" : testSource(path)),
    });
    expect(Object.keys(merged.testFiles ?? {})).toEqual(["a.test.ts", "only-two.test.ts"]);
    const kills = merged.testFiles?.["only-two.test.ts"]?.tests[0]?.id;
    expect(merged.files["two.ts"]?.mutants[0]?.killedBy).toEqual([kills]);
    expect(merged.files["two.ts"]?.mutants[0]?.coveredBy).toHaveLength(2);
  });

  it("takes from a file of the previous report the tests edited since it ran", () => {
    const previous: Report = {
      files: {
        "two.ts": {
          source: "two",
          mutants: [{ status: "Killed", coveredBy: ["0", "1"], killedBy: ["1"] }],
        },
      },
      testFiles: {
        "a.test.ts": { source: "a", tests: [{ id: "0", name: "first" }] },
        "b.test.ts": { source: "before", tests: [{ id: "1", name: "edited" }] },
      },
    };
    const shard: Report = {
      files: { "one.ts": { source: "one", mutants: [] } },
      testFiles: {
        "a.test.ts": { source: "a", tests: [{ id: "5", name: "first" }] },
        "b.test.ts": { source: "after", tests: [{ id: "6", name: "edited" }] },
      },
    };
    const merged = mergeReports({
      shards: [{ report: shard, files: new Set(["one.ts"]) }],
      previous,
      keep: sources("one.ts", "two.ts"),
      testSource,
    });
    const first = merged.testFiles?.["a.test.ts"]?.tests[0]?.id;
    expect(merged.files["two.ts"]?.mutants[0]).toMatchObject({
      coveredBy: [first],
      killedBy: [],
    });
  });

  it("refuses to merge nothing", () => {
    expect(() => mergeReports({ shards: [], previous: undefined, keep: [], testSource })).toThrow();
  });

  describe("of a file several shards share", () => {
    const startingAt =
      (line: number) =>
      (status: string, test: string): MutantResult => ({
        mutatorName: "BlockStatement",
        replacement: "{}",
        location: { start: { line, column: 1 }, end: { line: 5, column: 1 } },
        status,
        coveredBy: [test],
      });
    const lineIn = (index: number): number =>
      [1, 2, 3, 4, 5, 6, 7, 8].find((line) =>
        inPart({ index, of: 2 }, startingAt(line)("Killed", "0")),
      ) ?? 0;
    // A mutant of each part.
    const one = startingAt(lineIn(0));
    const other = startingAt(lineIn(1));
    const report = (mutants: readonly MutantResult[], testFiles: Report["testFiles"]): Report => ({
      files: { "one.ts": { source: "one.ts", mutants } },
      ...(testFiles === undefined ? {} : { testFiles }),
    });
    const part = (index: number, held: Report): ShardReport => ({
      report: held,
      files: new Set(["one.ts"]),
      parts: { "one.ts": { index, of: 2 } },
    });
    const merge = (shards: readonly ShardReport[], previous?: Report): Report =>
      mergeReports({ shards, previous, keep: sources("one.ts"), testSource });
    const verdicts = (merged: Report): readonly unknown[] => {
      const names = new Map(
        merged.testFiles?.["a.test.ts"]?.tests.map(({ id, name }) => [id, name]),
      );
      return (merged.files["one.ts"]?.mutants ?? []).map(({ status, coveredBy = [] }) => [
        status,
        ...coveredBy.map((id) => names.get(id)),
      ]);
    };

    it("joins the parts, each with its own tests", () => {
      const merged = merge([
        part(0, report([one("Killed", "0")], tests)),
        part(1, report([other("Survived", "7")], renumbered)),
      ]);
      expect(verdicts(merged)).toEqual([
        ["Killed", "first"],
        ["Survived", "second"],
      ]);
      expect(merged.files["one.ts"]?.mutants.map(({ id }) => id)).toEqual(["0", "1"]);
    });

    it("takes from the previous report the part of a shard that left none", () => {
      const previous = report([one("Survived", "9"), other("Timeout", "7")], renumbered);
      const merged = merge([part(0, report([one("Killed", "0")], tests))], previous);
      expect(verdicts(merged)).toEqual([
        ["Killed", "first"],
        ["Timeout", "second"],
      ]);
    });

    it("keeps the whole previous result when a part is missing and the file changed since", () => {
      const before = report([one("Survived", "9"), other("Timeout", "7")], renumbered);
      const previous: Report = {
        ...before,
        files: { "one.ts": { source: "before", mutants: before.files["one.ts"]?.mutants ?? [] } },
      };
      const merged = merge([part(0, report([one("Killed", "0")], tests))], previous);
      expect(merged.files["one.ts"]?.source).toBe("before");
      expect(verdicts(merged)).toEqual([
        ["Survived", "first"],
        ["Timeout", "second"],
      ]);
    });

    it("holds with no mutant, as it is now, a file that lost them all", () => {
      const none: Report = { files: {}, testFiles: tests };
      const previous: Report = {
        files: { "one.ts": { source: "before", mutants: [one("Killed", "0")] } },
        testFiles: tests,
      };
      const merged = merge([part(0, none), part(1, none)], previous);
      expect(merged.files["one.ts"]).toMatchObject({ source: "one.ts", mutants: [] });
    });

    it("leaves out a file no report holds whole", () => {
      const merged = merge([part(0, report([one("Killed", "0")], tests))]);
      expect(merged.files).toEqual({});
    });
  });
});
