// Reads the ANPD's page on international transfers and holds it against what Bounda expects: the
// lines a run prints, the summary of its job, and whether it fails.
import { readTransfersPage, TRANSFERS_URL } from "./anpd.ts";
import {
  type AdequacyCheck,
  annotation,
  type FetchFailedFunction,
  failure,
  received,
} from "./check.ts";
import { UnreadableSourceError } from "./eurlex.ts";
import { compareLgpd, describeLgpdDrift, type LgpdExpected } from "./lgpd-compare.ts";

export interface CheckLgpdArgs {
  // The ANPD's answer to `TRANSFERS_URL`.
  readonly html: string;
  readonly expected: LgpdExpected;
}

export interface CheckLgpdFunction {
  (args: CheckLgpdArgs): AdequacyCheck;
}

const HEADING = "## Brazil's adequacy list";

export const lgpdFetchFailed: FetchFailedFunction = (message) =>
  failure("ANPD unreachable", `Brazil's adequacy list could not be checked: ${message}.`, HEADING);

export const checkLgpd: CheckLgpdFunction = ({ html, expected }) => {
  let sentences: readonly string[];
  try {
    sentences = readTransfersPage(html);
    // Another page of the site served in its place shares a heading or two; a page rewritten is
    // read by hand all the same.
    const kept = expected.sentences.filter((sentence) => sentences.includes(sentence)).length;
    if (kept < expected.sentences.length / 2) {
      throw new UnreadableSourceError(
        `it has ${kept} of the ${expected.sentences.length} sentences the page had`,
      );
    }
  } catch (error) {
    if (!(error instanceof UnreadableSourceError)) throw error;
    return failure(
      "ANPD unreadable",
      `Brazil's adequacy list could not be read: ${error.message} (received ${received(html)}). Open ${TRANSFERS_URL} by hand and update .github/scripts/adequacy/anpd.ts if the page changed.`,
      HEADING,
    );
  }
  const drifts = compareLgpd({ sentences, expected }).map(describeLgpdDrift);
  if (drifts.length === 0) {
    const line = `The ANPD's page on international transfers says what it said, in ${sentences.length} sentences: LGPD_ADEQUATE_COUNTRIES matches it.`;
    return { failed: false, lines: [line], summary: `${HEADING}\n\n${line}\n` };
  }
  return {
    failed: true,
    lines: drifts.map((drift) => annotation("Brazilian adequacy list drifted", drift)),
    summary: `${HEADING}\n\n${TRANSFERS_URL} differs from Bounda's list:\n\n\`\`\`diff\n${drifts.join("\n")}\n\`\`\`\n`,
  };
};
