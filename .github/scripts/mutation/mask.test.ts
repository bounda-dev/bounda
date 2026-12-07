import { describe, expect, it } from "vitest";
import {
  maskSurvivors,
  NOT_TESTED_AGAIN,
  owesSurvivors,
  settleSurvivors,
  unmaskSurvivors,
} from "./mask.ts";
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
    "src/a:b.ts": {
      source: "a",
      mutants: [
        mutant(1, { coveredBy: ["0", "1"], killedBy: ["1"] }),
        mutant(2, { status: "Survived", coveredBy: ["0", "1"], testsCompleted: 2 }),
        mutant(3, { status: "NoCoverage", coveredBy: [] }),
        mutant(4, { status: "Survived", coveredBy: [] }),
        mutant(5, { status: "Timeout", coveredBy: ["0"] }),
      ],
    },
  },
  testFiles: {
    "kept.test.ts": { source: "kept", tests: [{ id: "0", name: "kept" }] },
    "edited.test.ts": { source: "before", tests: [{ id: "1", name: "edited" }] },
  },
};

const masked = maskSurvivors(seed);
const maskedSurvivor = masked.files["src/a:b.ts"]?.mutants[1] ?? mutant(0, {});

// What Stryker reports of a run on `masked`: the tests under its own ids, and on every result it
// reused the tests that cover the mutant now.
const ran = (
  mutants: readonly MutantResult[],
  testFiles: Report["testFiles"] = {
    "kept.test.ts": { source: "kept", tests: [{ id: "7", name: "kept" }] },
    "edited.test.ts": { source: "before", tests: [{ id: "8", name: "edited" }] },
  },
): Report => ({ files: { "src/a:b.ts": { source: "a", mutants } }, testFiles });

const unmasked = (report: Report): MutantResult | undefined =>
  unmaskSurvivors({ report, seed }).files["src/a:b.ts"]?.mutants[0];

describe("maskSurvivors", () => {
  it("hands in a survivor as killed by every test that covered it", () => {
    expect(maskedSurvivor).toMatchObject({
      status: "Killed",
      coveredBy: ["0", "1"],
      killedBy: ["0", "1"],
      testsCompleted: 2,
    });
    expect(maskedSurvivor.statusReason).toBe("bounda:known-survivor:1:src/a:b.ts");
  });

  it("leaves every other mutant as it was, a survivor no test covers included", () => {
    const [killed, , uncovered, alone, timedOut] = seed.files["src/a:b.ts"]?.mutants ?? [];
    expect(masked.files["src/a:b.ts"]?.mutants).toEqual([
      killed,
      maskedSurvivor,
      uncovered,
      alone,
      timedOut,
    ]);
    expect(masked.testFiles).toBe(seed.testFiles);
  });
});

describe("unmaskSurvivors", () => {
  it("gives a masked result Stryker reused its verdict back", () => {
    const survivor = unmasked(ran([{ ...maskedSurvivor, coveredBy: ["7", "8"], killedBy: ["7"] }]));
    expect(survivor).toEqual(
      mutant(2, { status: "Survived", coveredBy: ["7", "8"], testsCompleted: 2 }),
    );
  });

  it("says of a survivor a new test covers that no run tested it against it", () => {
    const survivor = unmasked(
      ran([{ ...maskedSurvivor, coveredBy: ["7", "8", "9"] }], {
        "kept.test.ts": { source: "kept", tests: [{ id: "7", name: "kept" }] },
        "edited.test.ts": { source: "before", tests: [{ id: "8", name: "edited" }] },
        "new.test.ts": { source: "new", tests: [{ id: "9", name: "new" }] },
      }),
    );
    expect(survivor).toMatchObject({
      status: "Survived",
      statusReason: NOT_TESTED_AGAIN,
      coveredBy: ["7", "8"],
    });
    expect(survivor).not.toHaveProperty("killedBy");
  });

  it("counts a test of a file edited since as one the survivor was never run against", () => {
    const survivor = unmasked(
      ran([{ ...maskedSurvivor, coveredBy: ["7", "8"] }], {
        "kept.test.ts": { source: "kept", tests: [{ id: "7", name: "kept" }] },
        "edited.test.ts": { source: "after", tests: [{ id: "8", name: "edited" }] },
      }),
    );
    expect(survivor).toMatchObject({ statusReason: NOT_TESTED_AGAIN, coveredBy: ["7"] });
  });

  it("lets a survivor the tests it survived still cover, and no other, stand as it was", () => {
    const survivor = unmasked(
      ran([{ ...maskedSurvivor, coveredBy: ["7"] }], {
        "kept.test.ts": { source: "kept", tests: [{ id: "7", name: "kept" }] },
      }),
    );
    expect(survivor).toEqual(
      mutant(2, { status: "Survived", coveredBy: ["7"], testsCompleted: 2 }),
    );
  });

  it("takes tests that share a file, a name and a start for one the survivor was run against", () => {
    const twice = {
      "kept.test.ts": {
        source: "kept",
        tests: [
          { id: "0", name: "kept" },
          { id: "1", name: "kept" },
        ],
      },
    };
    const survivor = mutant(1, { status: "Survived", coveredBy: ["0", "1"] });
    const lone: Report = {
      files: { "a.ts": { source: "a", mutants: [survivor] } },
      testFiles: twice,
    };
    const [masked] = maskSurvivors(lone).files["a.ts"]?.mutants ?? [];
    const report: Report = {
      files: {
        "a.ts": { source: "a", mutants: [{ ...masked, status: "Killed", coveredBy: ["4", "5"] }] },
      },
      testFiles: {
        "kept.test.ts": {
          source: "kept",
          tests: [
            { id: "4", name: "kept" },
            { id: "5", name: "kept" },
          ],
        },
      },
    };
    expect(unmaskSurvivors({ report, seed: lone }).files["a.ts"]?.mutants).toEqual([
      { ...survivor, coveredBy: ["4", "5"] },
    ]);
  });

  it("leaves the mutants Stryker tested, and those it reused unmasked, as it reported them", () => {
    const tested = [
      mutant(1, { coveredBy: ["7", "8"], killedBy: ["8"] }),
      mutant(2, { coveredBy: ["7", "8"], killedBy: ["8"], duration: 30 }),
      mutant(4, { status: "Survived", coveredBy: ["8"], duration: 12 }),
      mutant(5, { status: "Timeout", coveredBy: ["7"], statusReason: "Hit limit reached" }),
    ];
    const report = ran(tested);
    expect(unmaskSurvivors({ report, seed }).files["src/a:b.ts"]?.mutants).toEqual(tested);
  });

  it("keeps everything else of the report", () => {
    const report = { ...ran([]), schemaVersion: "1.0" };
    expect(unmaskSurvivors({ report, seed })).toEqual(report);
  });

  it("refuses a survivor that comes back killed with neither the mask's reason nor a run", () => {
    const report = ran([mutant(2, { coveredBy: ["7", "8"], killedBy: ["7"] })]);
    expect(() => unmaskSurvivors({ report, seed })).toThrow(
      "Stryker reused a masked survivor of src/a:b.ts without the mask's reason",
    );
  });

  it("takes a killed mutant of a file edited since the seed for a new one", () => {
    const report: Report = {
      ...ran([]),
      files: {
        "src/a:b.ts": {
          source: "edited",
          mutants: [mutant(2, { coveredBy: ["7"], killedBy: ["7"] })],
        },
      },
    };
    expect(() => unmaskSurvivors({ report, seed })).not.toThrow();
  });

  it("refuses the mask's reason on a mutant that is not killed", () => {
    const report = ran([{ ...maskedSurvivor, status: "Timeout" }]);
    expect(() => unmaskSurvivors({ report, seed })).toThrow(
      "A Timeout mutant carries the mask's reason",
    );
  });

  it("refuses a masked result the seed holds no survivor for", () => {
    const report = ran([{ ...maskedSurvivor, statusReason: "bounda:known-survivor:0:src/a:b.ts" }]);
    expect(() => unmaskSurvivors({ report, seed })).toThrow("The seed holds no survivor");
    const missing = ran([{ ...maskedSurvivor, statusReason: "bounda:known-survivor:1:gone.ts" }]);
    expect(() => unmaskSurvivors({ report: missing, seed })).toThrow("The seed holds no survivor");
  });
});

describe("settleSurvivors", () => {
  const owing: Report = {
    files: {
      "a.ts": {
        source: "a",
        mutants: [
          mutant(1, { status: "Survived", coveredBy: ["0"], statusReason: NOT_TESTED_AGAIN }),
          mutant(2, { statusReason: "expected 1 to be 2" }),
        ],
      },
    },
  };

  it("lets stand the verdict of a survivor a run without the mask reused", () => {
    expect(settleSurvivors(owing).files["a.ts"]?.mutants).toEqual([
      mutant(1, { status: "Survived", coveredBy: ["0"] }),
      mutant(2, { statusReason: "expected 1 to be 2" }),
    ]);
  });

  it("leaves a report that owes no survivor a test", () => {
    expect(owesSurvivors(owing)).toBe(true);
    expect(owesSurvivors(settleSurvivors(owing))).toBe(false);
    expect(owesSurvivors(seed)).toBe(false);
  });
});
