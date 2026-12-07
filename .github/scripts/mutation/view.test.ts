import { describe, expect, it } from "vitest";
import type { Report } from "./report.ts";
import { reportHtml, viewOf } from "./view.ts";

const report: Report = {
  schemaVersion: "1.0",
  thresholds: { high: 80, low: 60 },
  files: {
    "a.ts": {
      language: "typescript",
      source: "const a = '</script>';",
      mutants: [
        {
          id: "0",
          status: "Killed",
          mutatorName: "StringLiteral",
          replacement: '""',
          location: { start: { line: 1, column: 11 }, end: { line: 1, column: 22 } },
          statusReason: "expected '</script>'",
          coveredBy: ["0", "1"],
          killedBy: ["1"],
          duration: 12,
        },
      ],
    },
  },
  testFiles: { "a.test.ts": { source: "a", tests: [{ id: "0", name: "first" }] } },
};

describe("viewOf", () => {
  it("leaves out the tests and keeps everything else of every mutant", () => {
    const {
      coveredBy: _coveredBy,
      killedBy: _killedBy,
      ...mutant
    } = report.files["a.ts"]?.mutants[0] ?? {};
    expect(viewOf(report)).toEqual({
      schemaVersion: "1.0",
      thresholds: { high: 80, low: 60 },
      files: { "a.ts": { ...report.files["a.ts"], mutants: [mutant] } },
    });
  });
});

describe("reportHtml", () => {
  it("embeds the report and the element that shows it", () => {
    const html = reportHtml({ report: viewOf(report), elements: "/* elements */" });
    expect(html).toContain("/* elements */");
    expect(html).toContain('"mutatorName":"StringLiteral"');
    expect(html).toContain("<mutation-test-report-app");
  });

  it("lets no string of the report close the script it sits in", () => {
    const html = reportHtml({ report, elements: "" });
    expect(html).not.toContain("'</script>'");
    expect(html).toContain('<"+"/script>');
  });
});
