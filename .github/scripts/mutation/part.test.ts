import { describe, expect, it } from "vitest";
import { inPart, ownResults } from "./part.ts";
import type { MutantResult } from "./report.ts";

const at = (line: number, column: number): MutantResult => ({
  status: "Killed",
  location: { start: { line, column }, end: { line: line + 40, column } },
});
const mutants = Array.from({ length: 60 }, (_, index) => at(1 + (index % 20), 1 + (index % 7)));

describe("inPart", () => {
  it("puts every mutant in one part and no other, those over many lines included", () => {
    for (const of of [2, 3, 5]) {
      const parts = Array.from({ length: of }, (_, index) => ({ index, of }));
      for (const mutant of [...mutants, { status: "Killed" }]) {
        expect(parts.filter((part) => inPart(part, mutant))).toHaveLength(1);
      }
      for (const part of parts) {
        expect(mutants.some((mutant) => inPart(part, mutant))).toBe(true);
      }
    }
  });

  it("parts the mutants that start at one place", () => {
    const replacements = ["a <= b", "a >= b", "true", "false", "{}", '""', "a - b", "!a"];
    const together = replacements.map((replacement) => ({ ...at(1, 1), replacement }));
    const first = together.filter((mutant) => inPart({ index: 0, of: 2 }, mutant));
    expect(first.length).toBeGreaterThan(0);
    expect(first.length).toBeLessThan(together.length);
  });

  it("puts every mutant in a file held whole", () => {
    expect(mutants.every((mutant) => inPart(undefined, mutant))).toBe(true);
  });
});

describe("ownResults", () => {
  it("leaves only the files of the shard, and of one it shares only its part", () => {
    const part = { index: 1, of: 2 };
    const file = { source: "", mutants };
    const { files } = ownResults({
      report: { files: { "whole.ts": file, "shared.ts": file, "carried.ts": file } },
      files: new Set(["whole.ts", "shared.ts"]),
      parts: { "shared.ts": part },
    });
    expect(files).toEqual({
      "whole.ts": file,
      "shared.ts": { ...file, mutants: mutants.filter((mutant) => inPart(part, mutant)) },
    });
  });
});
