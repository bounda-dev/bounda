import { describe, expect, it } from "vitest";
import type { Report } from "./report.ts";
import { seedReport } from "./seed.ts";

// The pull request's last report: it knows `changed.ts` as the pull request left it.
const own: Report = {
  schemaVersion: "1.0",
  files: {
    "changed.ts": {
      source: "ours",
      mutants: [{ status: "Killed", coveredBy: ["0"], killedBy: ["0"] }],
    },
    "landed.ts": { source: "old", mutants: [{ status: "Survived", coveredBy: ["0"] }] },
    "gone.ts": { source: "gone", mutants: [] },
  },
  testFiles: { "a.test.ts": { source: "a", tests: [{ id: "0", name: "first" }] } },
};

// Main's report: it knows `landed.ts` as another pull request left it since.
const main: Report = {
  schemaVersion: "2.0",
  files: {
    "changed.ts": { source: "theirs", mutants: [{ status: "Survived", coveredBy: ["3"] }] },
    "landed.ts": {
      source: "new",
      mutants: [{ status: "Killed", coveredBy: ["3"], killedBy: ["3"] }],
    },
    "only-main.ts": { source: "stale", mutants: [{ status: "Timeout", coveredBy: ["3"] }] },
  },
  testFiles: { "a.test.ts": { source: "a", tests: [{ id: "3", name: "first" }] } },
};

const files = [
  { path: "changed.ts", source: "ours" },
  { path: "landed.ts", source: "new" },
  { path: "only-main.ts", source: "edited" },
  { path: "new.ts", source: "new" },
];

describe("seedReport", () => {
  it("is nothing without an earlier report", () => {
    expect(
      seedReport({ candidates: [], files, testSource: () => undefined, mode: "regressions" }),
    ).toBeUndefined();
  });

  it("is a lone report as it stands", () => {
    expect(
      seedReport({ candidates: [own], files, testSource: () => undefined, mode: "regressions" }),
    ).toBe(own);
  });

  it("takes each file from the first report that mutated the source it has now", () => {
    const seed = seedReport({
      candidates: [own, main],
      files,
      testSource: () => "a",
      mode: "regressions",
    });
    expect(seed?.files["changed.ts"]?.source).toBe("ours");
    expect(seed?.files["landed.ts"]?.source).toBe("new");
    expect(seed?.schemaVersion).toBe("1.0");
  });

  it("takes, of the reports that mutated a file as it is now, the one that leaves the least to run", () => {
    // The pull request's report is from before main edited `b.test.ts`, which main's knows.
    const behind: Report = {
      files: {
        "landed.ts": {
          source: "new",
          mutants: [
            { status: "Killed", coveredBy: ["0", "1"], killedBy: ["1"] },
            { status: "NoCoverage" },
          ],
        },
        "changed.ts": {
          source: "ours",
          mutants: [{ status: "Killed", coveredBy: ["0"], killedBy: ["0"] }],
        },
      },
      testFiles: {
        "a.test.ts": { source: "a", tests: [{ id: "0", name: "first" }] },
        "b.test.ts": { source: "before", tests: [{ id: "1", name: "second" }] },
      },
    };
    const ahead: Report = {
      files: {
        "landed.ts": {
          source: "new",
          mutants: [
            { status: "Killed", coveredBy: ["4", "5"], killedBy: ["5"] },
            { status: "NoCoverage" },
          ],
        },
        "changed.ts": {
          source: "ours",
          mutants: [{ status: "Killed", coveredBy: ["4"], killedBy: ["4"] }],
        },
      },
      testFiles: {
        "a.test.ts": { source: "a", tests: [{ id: "4", name: "first" }] },
        "b.test.ts": { source: "after", tests: [{ id: "5", name: "second" }] },
      },
    };
    const seed = seedReport({
      candidates: [behind, ahead],
      files,
      testSource: (path) => (path === "b.test.ts" ? "after" : "a"),
      mode: "regressions",
    });
    const second = seed?.testFiles?.["b.test.ts"]?.tests[0]?.id;
    expect(seed?.files["landed.ts"]?.mutants[0]?.killedBy).toEqual([second]);
    // Where neither leaves anything to run, the closest report keeps the file.
    expect(seed?.files["changed.ts"]).toEqual(behind.files["changed.ts"]);
  });

  it("takes a file no report mutated as it is now from the first that holds it", () => {
    const seed = seedReport({
      candidates: [own, main],
      files,
      testSource: () => "a",
      mode: "regressions",
    });
    expect(seed?.files["only-main.ts"]?.source).toBe("stale");
  });

  it("leaves out the files the package no longer mutates and those no report holds", () => {
    const seed = seedReport({
      candidates: [own, main],
      files,
      testSource: () => "a",
      mode: "regressions",
    });
    expect(Object.keys(seed?.files ?? {})).toEqual(["changed.ts", "landed.ts", "only-main.ts"]);
  });

  it("numbers the tests of every report as one", () => {
    const seed = seedReport({
      candidates: [own, main],
      files,
      testSource: () => "a",
      mode: "regressions",
    });
    const [test] = seed?.testFiles?.["a.test.ts"]?.tests ?? [];
    expect(seed?.testFiles?.["a.test.ts"]?.tests).toHaveLength(1);
    expect(seed?.files["changed.ts"]?.mutants[0]?.killedBy).toEqual([test?.id]);
    expect(seed?.files["landed.ts"]?.mutants[0]?.killedBy).toEqual([test?.id]);
  });

  it("takes from a mutant the tests its report knew before an edit", () => {
    const edited: Report = {
      ...main,
      testFiles: { "a.test.ts": { source: "before", tests: [{ id: "3", name: "first" }] } },
    };
    const seed = seedReport({
      candidates: [own, edited],
      files,
      testSource: () => "a",
      mode: "regressions",
    });
    expect(seed?.testFiles?.["a.test.ts"]?.source).toBe("a");
    expect(seed?.files["landed.ts"]?.mutants[0]).toMatchObject({ coveredBy: [], killedBy: [] });
  });

  it("keeps a test file as the report that knows it as it is now holds it", () => {
    const behind: Report = {
      ...own,
      testFiles: { "a.test.ts": { source: "before", tests: [{ id: "0", name: "first" }] } },
    };
    const seed = seedReport({
      candidates: [behind, main],
      files,
      testSource: () => "a",
      mode: "regressions",
    });
    expect(seed?.testFiles?.["a.test.ts"]?.source).toBe("a");
    expect(seed?.files["changed.ts"]?.mutants[0]).toMatchObject({ coveredBy: [], killedBy: [] });
    expect(seed?.files["landed.ts"]?.mutants[0]?.killedBy).toHaveLength(1);
  });
});
