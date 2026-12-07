import { describe, expect, it } from "vitest";
import { undetectedBy } from "./found.ts";
import type { MutantResult, Report } from "./report.ts";

const mutant = (line: number, fields: Partial<MutantResult>): MutantResult => ({
  status: "Killed",
  mutatorName: "BlockStatement",
  replacement: "{}",
  location: { start: { line, column: 1 }, end: { line, column: 9 } },
  ...fields,
});

const seed: Report = {
  files: {
    "a.ts": {
      source: "a",
      mutants: [mutant(1, { status: "NoCoverage" }), mutant(2, { status: "Survived" })],
    },
    "edited.ts": { source: "before", mutants: [mutant(1, { status: "NoCoverage" })] },
  },
};

const report: Report = {
  files: {
    "a.ts": {
      source: "a",
      mutants: [
        mutant(1, { status: "NoCoverage" }),
        mutant(2, { status: "Survived" }),
        mutant(3, { status: "Survived", duration: 40 }),
        mutant(4, { status: "NoCoverage" }),
        mutant(5, { status: "Killed", duration: 5 }),
        mutant(6, { status: "Timeout", duration: 900 }),
      ],
    },
    "edited.ts": { source: "after", mutants: [mutant(1, { status: "NoCoverage" })] },
    "other.ts": { source: "other", mutants: [mutant(1, { status: "Survived", duration: 3 })] },
  },
};

const lines = (found: ReturnType<typeof undetectedBy>): readonly string[] =>
  found.map(({ path, mutant: { location } }) => `${path}:${location?.start.line}`);

describe("undetectedBy", () => {
  it("finds the survivors the run tested and the mutants no test covers any more", () => {
    const found = undetectedBy({ shards: [{ report, files: new Set(["a.ts"]) }], seed });
    expect(lines(found)).toEqual(["a.ts:3", "a.ts:4"]);
  });

  it("counts every uncovered mutant of a file edited since the seed, or new to it", () => {
    const shards = [{ report, files: new Set(["edited.ts", "a.ts"]) }];
    expect(lines(undetectedBy({ shards, seed }))).toContain("edited.ts:1");
    expect(lines(undetectedBy({ shards, seed: undefined }))).toEqual([
      "a.ts:1",
      "a.ts:3",
      "a.ts:4",
      "edited.ts:1",
    ]);
  });

  it("leaves the files a shard only carries to the shard that mutated them", () => {
    const found = undetectedBy({
      shards: [
        { report, files: new Set(["a.ts"]) },
        { report, files: new Set(["other.ts"]) },
      ],
      seed,
    });
    expect(lines(found)).toEqual(["a.ts:3", "a.ts:4", "other.ts:1"]);
  });
});
