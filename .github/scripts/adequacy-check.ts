// Holds `ADEQUATE_COUNTRIES` and `PARTIAL_ADEQUACY` against the European Commission's list of
// adequacy decisions, and each decision against EUR-Lex's record of it, and fails on any difference:
// `node .github/scripts/adequacy-check.ts [page.html [statuses.json acts-in-force.json [uk [fadp [lgpd]]]]]`,
// which reads each source from its file when one is given and fetches it otherwise. It holds the United
// Kingdom's list, `UK_ADEQUATE_COUNTRIES` and `UK_PARTIAL_ADEQUACY`, against legislation.gov.uk the
// same way, and Switzerland's, `FADP_ADEQUATE_COUNTRIES` and `FADP_PARTIAL_ADEQUACY`, against Fedlex,
// and Brazil's, `LGPD_ADEQUATE_COUNTRIES`, against the ANPD's page; `uk`, `fadp` and `lgpd` are
// directories with their answers, named as in `adequacy/fixtures`.
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { COUNTRY_CODES } from "../../packages/core/src/modules/recipient.ts";
import { TRANSFERS_URL } from "./adequacy/anpd.ts";
import {
  type AdequacyCheck,
  checkAdequacy,
  checkInForce,
  eurLexFetchFailed,
  fetchFailed,
} from "./adequacy/check.ts";
import { nameIndex } from "./adequacy/entry.ts";
import { ACTS_IN_FORCE_QUERY, queryUrl, SPARQL_RESULTS, statusQuery } from "./adequacy/eurlex.ts";
import {
  ALIASES,
  DECIDED_COUNTRIES,
  DECISIONS,
  ORGANISATIONS,
  OTHER_ACTS,
  SCOPES,
} from "./adequacy/expected.ts";
import { checkFadp, fadpFetchFailed } from "./adequacy/fadp-check.ts";
import { FADP_EXPECTED, FADP_INDEX } from "./adequacy/fadp-expected.ts";
import { VERSIONS_URL } from "./adequacy/fedlex.ts";
import { fetchPage, PageFetchError } from "./adequacy/fetch.ts";
import { checkLgpd, lgpdFetchFailed } from "./adequacy/lgpd-check.ts";
import { LGPD_EXPECTED } from "./adequacy/lgpd-expected.ts";
import { checkUk, ukFetchFailed } from "./adequacy/uk-check.ts";
import { UK_EXPECTED } from "./adequacy/uk-expected.ts";
import { effectsUrl, SCHEDULE_URL, SEARCH_URLS } from "./adequacy/uk-legislation.ts";

const URL =
  "https://commission.europa.eu/law/law-topic/data-protection/international-dimension-data-protection/adequacy-decisions_en";

const [pageFile, statusesFile, actsFile, ukDirectory, fadpDirectory, lgpdDirectory] =
  process.argv.slice(2);

const today = new Date().toISOString().slice(0, 10);

const fetched = (url: string, accept: string): Promise<string> =>
  fetchPage({
    url,
    accept,
    fetch,
    wait: async (milliseconds) => {
      await setTimeout(milliseconds);
    },
    attempts: 3,
    timeoutMs: 60_000,
  });

const readPage = async (): Promise<AdequacyCheck> => {
  let html: string;
  try {
    html =
      pageFile === undefined ? await fetched(URL, "text/html") : readFileSync(pageFile, "utf8");
  } catch (error) {
    if (error instanceof PageFetchError) return fetchFailed(error.message);
    throw error;
  }
  return checkAdequacy({
    html,
    url: URL,
    index: nameIndex({ countries: COUNTRY_CODES, aliases: ALIASES, organisations: ORGANISATIONS }),
    expected: { countries: DECIDED_COUNTRIES, organisations: ORGANISATIONS, scopes: SCOPES },
  });
};

const readEurLex = async (): Promise<AdequacyCheck> => {
  let statuses: string;
  let actsInForce: string;
  try {
    [statuses, actsInForce] =
      statusesFile === undefined || actsFile === undefined
        ? await Promise.all([
            fetched(queryUrl(statusQuery(Object.values(DECISIONS))), SPARQL_RESULTS),
            fetched(queryUrl(ACTS_IN_FORCE_QUERY), SPARQL_RESULTS),
          ])
        : [readFileSync(statusesFile, "utf8"), readFileSync(actsFile, "utf8")];
  } catch (error) {
    if (error instanceof PageFetchError) return eurLexFetchFailed(error.message);
    throw error;
  }
  return checkInForce({
    statuses,
    actsInForce,
    expected: { decisions: DECISIONS, otherActs: OTHER_ACTS },
    today,
  });
};

const readUk = async (): Promise<AdequacyCheck> => {
  const read = async (url: string, accept: string, file: string): Promise<string> =>
    ukDirectory === undefined
      ? await fetched(url, accept)
      : readFileSync(join(ukDirectory, file), "utf8");
  const feed = "application/atom+xml";
  try {
    const [schedule, searches, effects] = await Promise.all([
      read(SCHEDULE_URL, "application/xml", "schedule-21.xml"),
      Promise.all(SEARCH_URLS.map((url, index) => read(url, feed, `search-${index + 1}.xml`))),
      Promise.all(
        Object.keys(UK_EXPECTED.regulations).map(async (path) => [
          path,
          await read(effectsUrl(path), feed, `changes-${path.replaceAll("/", "-")}.xml`),
        ]),
      ),
    ]);
    return checkUk({
      schedule,
      searches,
      effects: Object.fromEntries(effects),
      expected: UK_EXPECTED,
    });
  } catch (error) {
    if (error instanceof PageFetchError) return ukFetchFailed(error.message);
    throw error;
  }
};

const readFadp = async (): Promise<AdequacyCheck> => {
  const read = async (url: string, accept: string, file: string): Promise<string> =>
    fadpDirectory === undefined
      ? await fetched(url, accept)
      : readFileSync(join(fadpDirectory, file), "utf8");
  try {
    return await checkFadp({
      versions: await read(VERSIONS_URL, SPARQL_RESULTS, "versions.json"),
      readOrdinance: (url) => read(url, "application/xml", "ordinance.xml"),
      index: FADP_INDEX,
      expected: FADP_EXPECTED,
      today,
    });
  } catch (error) {
    if (error instanceof PageFetchError) return fadpFetchFailed(error.message);
    throw error;
  }
};

const readLgpd = async (): Promise<AdequacyCheck> => {
  try {
    const html =
      lgpdDirectory === undefined
        ? await fetched(TRANSFERS_URL, "text/html")
        : readFileSync(join(lgpdDirectory, "transfers.html"), "utf8");
    return checkLgpd({ html, expected: LGPD_EXPECTED });
  } catch (error) {
    if (error instanceof PageFetchError) return lgpdFetchFailed(error.message);
    throw error;
  }
};

const checks = await Promise.all([readPage(), readEurLex(), readUk(), readFadp(), readLgpd()]);
const summaryFile = process.env.GITHUB_STEP_SUMMARY;
for (const { lines, summary } of checks) {
  process.stdout.write(`${lines.join("\n")}\n`);
  if (summaryFile !== undefined && summaryFile !== "") appendFileSync(summaryFile, `${summary}\n`);
}
if (checks.some(({ failed }) => failed)) process.exitCode = 1;
