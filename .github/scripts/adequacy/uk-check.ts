// Reads the United Kingdom's law and holds it against what Bounda expects: the lines a run prints,
// the summary of its job, and whether it fails.
import { type AdequacyCheck, annotation, type FetchFailedFunction, failure } from "./check.ts";
import { UnreadableSourceError } from "./eurlex.ts";
import { compareUk, describeUkDrift, type UkDrift, type UkExpected } from "./uk-compare.ts";
import { readEffects, readInstruments, readSchedule } from "./uk-legislation.ts";

export interface CheckUkArgs {
  // legislation.gov.uk's answer to `SCHEDULE_URL`, to each of `SEARCH_URLS`, and to `effectsUrl`
  // for each of the regulations, by their path.
  readonly schedule: string;
  readonly searches: readonly string[];
  readonly effects: Readonly<Record<string, string>>;
  readonly expected: UkExpected;
}

export interface CheckUkFunction {
  (args: CheckUkArgs): AdequacyCheck;
}

const HEADING = "## The United Kingdom's adequacy list";

export const ukFetchFailed: FetchFailedFunction = (message) =>
  failure(
    "legislation.gov.uk unreachable",
    `The United Kingdom's adequacy list could not be checked: ${message}.`,
    HEADING,
  );

// Names the answer that could not be read, which the readers do not know.
const reading = <Read>(source: string, read: () => Read): Read => {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof UnreadableSourceError)) throw error;
    throw new UnreadableSourceError(`${source}: ${error.message}`);
  }
};

export const checkUk: CheckUkFunction = ({ schedule, searches, effects, expected }) => {
  let found: readonly UkDrift[];
  try {
    found = compareUk({
      schedule: reading("Schedule 21", () => readSchedule(schedule)),
      instruments: searches.flatMap((feed, index) =>
        reading(`search ${index + 1} of SEARCH_URLS`, () => readInstruments(feed)),
      ),
      effects: Object.fromEntries(
        Object.entries(effects).map(([path, feed]) => [
          path,
          reading(`the changes to ${path}`, () => readEffects(feed)),
        ]),
      ),
      expected,
    });
  } catch (error) {
    if (!(error instanceof UnreadableSourceError)) throw error;
    return failure(
      "legislation.gov.uk unreadable",
      `The United Kingdom's adequacy list could not be read, ${error.message}. Open it by hand and update .github/scripts/adequacy/uk-legislation.ts if its answer changed.`,
      HEADING,
    );
  }
  const drifts = found.map(describeUkDrift);
  if (drifts.length === 0) {
    const line = `legislation.gov.uk has paragraphs 4 and 5 of Schedule 21 to the Data Protection Act 2018 as they were on ${expected.since["4"]} and ${expected.since["5"]}, ${Object.keys(expected.regulations).join(" and ")} unchanged, and no other instrument that may approve transfers: UK_ADEQUATE_COUNTRIES and UK_PARTIAL_ADEQUACY match them.`;
    return { failed: false, lines: [line], summary: `${HEADING}\n\n${line}\n` };
  }
  return {
    failed: true,
    lines: drifts.map((drift) => annotation("UK adequacy list drifted", drift)),
    summary: `${HEADING}\n\nlegislation.gov.uk differs from Bounda's list:\n\n\`\`\`diff\n${drifts.join("\n")}\n\`\`\`\n`,
  };
};
