import { describe, expect, it } from "vitest";
import { killersOf } from "./killers.ts";
import { type MutantResult, mutantKey, type Report } from "./report.ts";

const mutant = (line: number, result: Partial<MutantResult>): MutantResult => ({
  status: "Killed",
  mutatorName: "BooleanLiteral",
  replacement: "false",
  location: { start: { line, column: 1 }, end: { line, column: 5 } },
  ...result,
});

const KILLED = mutant(1, { killedBy: ["7"], coveredBy: ["3", "7"] });
const SURVIVED = mutant(2, { status: "Survived", coveredBy: ["3"] });
const TIMED_OUT = mutant(3, { status: "Timeout", coveredBy: ["3"] });

const report: Report = {
  files: {
    "src/a.ts": { source: "a", mutants: [KILLED, SURVIVED, TIMED_OUT] },
    "src/edited.ts": { source: "before", mutants: [KILLED] },
    "src/other.ts": { source: "other", mutants: [KILLED] },
  },
  testFiles: {
    "src/a.test.ts": { tests: [{ id: "3", name: "covers" }] },
    "src/b.test.ts": { tests: [{ id: "7", name: "kills" }] },
  },
};
const sourceOf = (path: string): string | undefined =>
  ({ "src/a.ts": "a", "src/edited.ts": "after", "src/other.ts": "other", "src/new.ts": "new" })[
    path
  ];

describe("killersOf", () => {
  it("names the test file that killed each mutant of the files at hand, and of no other", () => {
    expect(killersOf({ report, files: ["src/a.ts", "src/new.ts"], sourceOf })).toEqual({
      "src/a.ts": { [mutantKey(KILLED)]: "src/b.test.ts" },
    });
  });

  it("names none for a file edited since, whose mutants may be others", () => {
    expect(killersOf({ report, files: ["src/edited.ts"], sourceOf })).toEqual({});
  });

  it("names none without an earlier report", () => {
    expect(killersOf({ report: undefined, files: ["src/a.ts"], sourceOf })).toEqual({});
  });
});
