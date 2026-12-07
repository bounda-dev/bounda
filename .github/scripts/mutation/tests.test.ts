import { describe, expect, it } from "vitest";
import type { Report } from "./report.ts";
import { numberTests } from "./tests.ts";

const ours: Report = {
  files: {
    "a.ts": {
      source: "a",
      mutants: [{ status: "Killed", coveredBy: ["0", "1"], killedBy: ["1"] }],
    },
  },
  testFiles: {
    "same.test.ts": { source: "same", tests: [{ id: "0", name: "same" }] },
    "edited.test.ts": { source: "after", tests: [{ id: "1", name: "edited" }] },
  },
};

// Another run's report: the same tests under other ids, one of its files before an edit.
const theirs: Report = {
  files: {
    "b.ts": {
      source: "b",
      mutants: [{ status: "Killed", coveredBy: ["4", "5", "6"], killedBy: ["4", "5"] }],
    },
  },
  testFiles: {
    "edited.test.ts": { source: "before", tests: [{ id: "4", name: "edited" }] },
    "same.test.ts": {
      source: "same",
      tests: [
        { id: "5", name: "same" },
        { id: "6", name: "only theirs" },
      ],
    },
  },
};

const idOf = (testFiles: Report["testFiles"], path: string, name: string): string | undefined =>
  testFiles?.[path]?.tests.find((test) => test.name === name)?.id;

describe("numberTests", () => {
  it("gives a test one id across the reports that hold its file with the same source", () => {
    const { testFiles, renumber } = numberTests({ reports: [ours, theirs] });
    const same = idOf(testFiles, "same.test.ts", "same");
    const [mutant] = renumber(theirs, theirs.files["b.ts"] ?? { source: "", mutants: [] }).mutants;
    expect(mutant?.coveredBy).toContain(same);
    expect(mutant?.killedBy).toEqual([same]);
  });

  it("keeps the first report's source of a test file the reports hold with different ones", () => {
    const { testFiles } = numberTests({ reports: [ours, theirs] });
    expect(testFiles["edited.test.ts"]?.source).toBe("after");
    expect(testFiles["edited.test.ts"]?.tests.map(({ name }) => name)).toEqual(["edited"]);
  });

  it("takes from a mutant the tests of a file its report holds with another source", () => {
    const { testFiles, renumber } = numberTests({ reports: [ours, theirs] });
    const [mutant] = renumber(theirs, theirs.files["b.ts"] ?? { source: "", mutants: [] }).mutants;
    const edited = idOf(testFiles, "edited.test.ts", "edited");
    expect(mutant?.coveredBy).not.toContain(edited);
    expect(mutant?.coveredBy).toHaveLength(2);
    expect(mutant?.killedBy).toHaveLength(1);
  });

  it("keeps a later report's source when it is the test file's source now", () => {
    const { testFiles, renumber } = numberTests({
      reports: [ours, theirs],
      testSource: (path) => (path === "edited.test.ts" ? "before" : "same"),
    });
    expect(testFiles["edited.test.ts"]?.source).toBe("before");
    const [mine] = renumber(ours, ours.files["a.ts"] ?? { source: "", mutants: [] }).mutants;
    expect(mine?.coveredBy).toEqual([idOf(testFiles, "same.test.ts", "same")]);
    expect(mine?.killedBy).toEqual([]);
  });

  it("lists the tests of every report that holds the kept source", () => {
    const { testFiles } = numberTests({ reports: [ours, theirs] });
    expect(testFiles["same.test.ts"]?.tests.map(({ name }) => name)).toEqual([
      "same",
      "only theirs",
    ]);
    const ids = Object.values(testFiles).flatMap(({ tests }) => tests.map(({ id }) => id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("takes tests that share a file, a name and a start for one, listed once on a mutant", () => {
    const twice: Report = {
      files: {
        "a.ts": {
          source: "a",
          mutants: [{ status: "Killed", coveredBy: ["0", "1"], killedBy: ["1"] }],
        },
      },
      testFiles: {
        "a.test.ts": {
          source: "a",
          tests: [
            { id: "0", name: "runs in two environments" },
            { id: "1", name: "runs in two environments" },
          ],
        },
      },
    };
    const { testFiles, renumber } = numberTests({ reports: [twice] });
    expect(testFiles["a.test.ts"]?.tests).toHaveLength(1);
    const [mutant] = renumber(twice, twice.files["a.ts"] ?? { source: "", mutants: [] }).mutants;
    expect(mutant?.coveredBy).toEqual(["0"]);
    expect(mutant?.killedBy).toEqual(["0"]);
  });

  it("tells apart two tests of one name in a file by where they start, as Stryker does", () => {
    const at = (line: number) => ({ start: { line, column: 3 } });
    const one: Report = {
      files: {
        "a.ts": {
          source: "a",
          mutants: [{ status: "Killed", coveredBy: ["0", "1"], killedBy: ["1"] }],
        },
      },
      testFiles: {
        "a.test.ts": {
          source: "a",
          tests: [
            { id: "0", name: "works", location: at(10) },
            { id: "1", name: "works", location: at(50) },
          ],
        },
      },
    };
    const other: Report = {
      files: {},
      testFiles: {
        "a.test.ts": { source: "a", tests: [{ id: "8", name: "works", location: at(50) }] },
      },
    };
    const { testFiles, renumber } = numberTests({ reports: [other, one] });
    expect(testFiles["a.test.ts"]?.tests).toEqual([
      { id: "0", name: "works", location: at(50) },
      { id: "1", name: "works", location: at(10) },
    ]);
    const [mutant] = renumber(one, one.files["a.ts"] ?? { source: "", mutants: [] }).mutants;
    expect(mutant?.coveredBy).toEqual(["1", "0"]);
    expect(mutant?.killedBy).toEqual(["0"]);
  });

  it("takes a test without a location for the one that starts the file", () => {
    const placed: Report = {
      files: {},
      testFiles: {
        "a.test.ts": {
          source: "a",
          tests: [
            { id: "3", name: "declared elsewhere", location: { start: { line: 1, column: 1 } } },
          ],
        },
      },
    };
    const unplaced: Report = {
      files: { "a.ts": { source: "a", mutants: [{ status: "Killed", killedBy: ["5"] }] } },
      testFiles: { "a.test.ts": { source: "a", tests: [{ id: "5", name: "declared elsewhere" }] } },
    };
    const { testFiles, renumber } = numberTests({ reports: [placed, unplaced] });
    expect(testFiles["a.test.ts"]?.tests).toHaveLength(1);
    const [mutant] = renumber(
      unplaced,
      unplaced.files["a.ts"] ?? { source: "", mutants: [] },
    ).mutants;
    expect(mutant?.killedBy).toEqual(["0"]);
  });

  it("leaves a mutant without tests as it was", () => {
    const { renumber } = numberTests({ reports: [ours] });
    const result = { source: "c", mutants: [{ status: "NoCoverage" }] };
    expect(renumber(ours, result)).toEqual(result);
  });
});
