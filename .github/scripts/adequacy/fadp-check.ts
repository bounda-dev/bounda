// Reads annex 1 to the Swiss Data Protection Ordinance in the version in force and holds it against
// what Bounda expects: the lines a run prints, the summary of its job, and whether it fails.
import { type AdequacyCheck, annotation, type FetchFailedFunction, failure } from "./check.ts";
import type { NameIndex } from "./entry.ts";
import { UnreadableSourceError } from "./eurlex.ts";
import { compareFadp, describeFadpDrift, type FadpExpected } from "./fadp-compare.ts";
import { type Annex, readAnnex, type Version, versionInForce } from "./fedlex.ts";

export interface CheckFadpArgs {
  // Fedlex's answer to `VERSIONS_URL`.
  readonly versions: string;
  readonly readOrdinance: (url: string) => Promise<string>;
  readonly index: NameIndex;
  readonly expected: FadpExpected;
  // The day of the run, `YYYY-MM-DD`.
  readonly today: string;
}

export interface CheckFadpFunction {
  // Rejects with what `readOrdinance` rejects with.
  (args: CheckFadpArgs): Promise<AdequacyCheck>;
}

const HEADING = "## Switzerland's adequacy list";

export const fadpFetchFailed: FetchFailedFunction = (message) =>
  failure(
    "Fedlex unreachable",
    `Switzerland's adequacy list could not be checked: ${message}.`,
    HEADING,
  );

export const checkFadp: CheckFadpFunction = async ({
  versions,
  readOrdinance,
  index,
  expected,
  today,
}) => {
  let version: Version;
  let annex: Annex;
  try {
    version = versionInForce(versions, today);
    annex = readAnnex(await readOrdinance(version.url), version);
  } catch (error) {
    if (!(error instanceof UnreadableSourceError)) throw error;
    return failure(
      "Fedlex unreadable",
      `Switzerland's adequacy list could not be read: ${error.message}. Open https://www.fedlex.admin.ch/eli/cc/2022/568/de by hand and update .github/scripts/adequacy/fedlex.ts if its answer changed.`,
      HEADING,
    );
  }
  const read = `Fedlex has annex 1 to the Data Protection Ordinance in force in the version of ${version.from}, with ${annex.entries.length} entries: ${annex.entries.map(({ name }) => name).join("; ")}.`;
  const drifts = compareFadp({ annex, index, expected }).map(describeFadpDrift);
  if (drifts.length === 0) {
    const matches = "FADP_ADEQUATE_COUNTRIES and FADP_PARTIAL_ADEQUACY match it.";
    return {
      failed: false,
      lines: [read, matches],
      summary: `${HEADING}\n\n${read}\n\n${matches}\n`,
    };
  }
  return {
    failed: true,
    lines: [read, ...drifts.map((drift) => annotation("Swiss adequacy list drifted", drift))],
    summary: `${HEADING}\n\n${read}\n\nIt differs from Bounda's:\n\n\`\`\`diff\n${drifts.join("\n")}\n\`\`\`\n`,
  };
};
