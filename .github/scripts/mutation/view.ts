import type { FileResult, MutantResult, Report } from "./report.ts";

export interface ViewOfFunction {
  (report: Report): Report;
}

// The report as people read it, in a browser or on the Stryker dashboard: every mutant with its
// source and verdict, without the tests. The lists of the tests that cover each mutant are most
// of a report's size, a hundred megabytes for `core`, which the dashboard times out on and a
// browser is slow to open.
export const viewOf: ViewOfFunction = ({ testFiles: _testFiles, ...report }) => ({
  ...report,
  files: Object.fromEntries(
    Object.entries(report.files).map(([path, result]): [string, FileResult] => [
      path,
      {
        ...result,
        mutants: result.mutants.map(
          ({ coveredBy: _coveredBy, killedBy: _killedBy, ...mutant }): MutantResult => mutant,
        ),
      },
    ]),
  ),
});

export interface ReportHtmlArgs {
  readonly report: Report;
  // The source of mutation-testing-elements, the web component Stryker's own HTML report embeds.
  readonly elements: string;
}

export interface ReportHtmlFunction {
  (args: ReportHtmlArgs): string;
}

// The page Stryker's HTML reporter writes, for a report Stryker did not write: the merged one.
// `<` is split so that no string of the report closes the script.
export const reportHtml: ReportHtmlFunction = ({ report, elements }) => `<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8">
    <script>
      ${elements}
    </script>
  </head>
  <body>
    <mutation-test-report-app titlePostfix="Stryker">
      Your browser doesn't support custom elements.
    </mutation-test-report-app>
    <script>
      const app = document.querySelector('mutation-test-report-app');
      app.report = ${JSON.stringify(report).replace(/</g, '<"+"')};
      function updateTheme() {
        document.body.style.backgroundColor = app.themeBackgroundColor;
      }
      app.addEventListener('theme-changed', updateTheme);
      updateTheme();
    </script>
  </body>
</html>
`;
