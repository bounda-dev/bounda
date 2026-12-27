import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type CheckFadpArgs, checkFadp, fadpFetchFailed } from "./fadp-check.ts";
import { FADP_EXPECTED, FADP_INDEX } from "./fadp-expected.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`fixtures/fadp/${name}`, import.meta.url), "utf8");

const versions = fixture("versions.json");
const ordinance = fixture("ordinance.xml");

const check = (xml: string = ordinance, changes: Partial<CheckFadpArgs> = {}) =>
  checkFadp({
    versions,
    readOrdinance: async () => xml,
    index: FADP_INDEX,
    expected: FADP_EXPECTED,
    today: "2026-12-27",
    ...changes,
  });

const drifts = async (xml: string): Promise<readonly string[]> => {
  const { failed, lines } = await check(xml);
  expect(failed).toBe(true);
  return lines
    .slice(1)
    .map((line) => line.replace("::error title=Swiss adequacy list drifted::", ""));
};

const row = (name: string, condition = ""): string =>
  `<tr><td><p>45</p></td><td><p>${name}</p></td><td>${condition}</td></tr>`;

const withRow = (added: string): string => ordinance.replace("</table>", `${added}</table>`);

const rowOf = (name: string): RegExp =>
  new RegExp(`<tr>(?:(?!</tr>)[\\s\\S])*<p>${name}\\*+</p>[\\s\\S]*?</tr>`);

describe("checkFadp", () => {
  it("passes on the annex as Bounda knows it, saying what it read", async () => {
    const { failed, lines, summary } = await check();
    expect(failed).toBe(false);
    expect(lines).toEqual([
      expect.stringMatching(
        /^Fedlex has annex 1 to the Data Protection Ordinance in force in the version of 2025-12-01, with 44 entries: Deutschland; Andorra; .*; Uruguay; Vereinigte Staaten\.$/,
      ),
      "FADP_ADEQUATE_COUNTRIES and FADP_PARTIAL_ADEQUACY match it.",
    ]);
    expect(summary).toBe(`## Switzerland's adequacy list\n\n${lines.join("\n\n")}\n`);
  });

  it("reads the XML the version in force names", async () => {
    const asked: string[] = [];
    await check(ordinance, {
      readOrdinance: async (url) => {
        asked.push(url);
        return ordinance;
      },
    });
    expect(asked).toEqual([
      "https://fedlex.data.admin.ch/filestore/fedlex.data.admin.ch/eli/cc/2022/568/20251201/de/xml/fedlex-data-admin-ch-eli-cc-2022-568-20251201-de-xml-2.xml",
    ]);
  });

  it("fails when a country enters the annex, whole or with a condition", async () => {
    expect(await drifts(withRow(row("Japan***")))).toEqual([
      "+ Japan (JP): annex 1 lists it, missing from FADP_ADEQUATE_COUNTRIES, or in FADP_TERRITORIES as one it does not name",
    ]);
    expect(await drifts(withRow(row("Brasilien", "<p>Nur Private.</p>")))).toEqual([
      '+ Brazil (BR), with "Nur Private.": annex 1 lists it, missing from FADP_PARTIAL_ADEQUACY',
    ]);
  });

  it("fails when a country leaves the annex", async () => {
    expect(await drifts(ordinance.replace(rowOf("Israel"), ""))).toEqual([
      "- Israel (IL): in FADP_ADEQUATE_COUNTRIES or FADP_PARTIAL_ADEQUACY, and annex 1 no longer lists it",
    ]);
  });

  it("fails when the words beside a country change, saying which", async () => {
    const then =
      "read whom its entry covers, then update FADP_CONDITIONS, and FADP_ADEQUATE_COUNTRIES or FADP_PARTIAL_ADEQUACY with it";
    expect(await drifts(ordinance.replace("Québec, British", "British"))).toEqual([
      `~ Canada (CA): beside its name annex 1 says nothing where it said "Québec,"; ${then}`,
    ]);
    const narrowed = ordinance.replace(
      /(<p>Uruguay\*+<\/p>\s*<\/td>\s*<td>)/,
      "$1<p>Nur Private.</p>",
    );
    expect(await drifts(narrowed)).toEqual([
      `~ Uruguay (UY): beside its name annex 1 says "Nur Private." where it said nothing; ${then}`,
    ]);
    const inItsName = ordinance.replace(/(<p>Uruguay)\*+/, "$1 (nur Private)");
    expect(await drifts(inItsName)).toEqual([
      `~ Uruguay (UY): beside its name annex 1 says "(nur Private)" where it said nothing; ${then}`,
    ]);
    const whole = ordinance.replace(rowOf("Vereinigte Staaten"), row("Vereinigte Staaten***"));
    expect(await drifts(whole)).toEqual([
      expect.stringMatching(
        /^~ United States \(US\): beside its name annex 1 says nothing where it said "Für Personendaten, .* profitiert\."; read/,
      ),
    ]);
  });

  it("fails when the notes the asterisks lead to change", async () => {
    expect(await drifts(ordinance.replace("Zusammenarbeit nicht mit", "Hilfe nicht mit"))).toEqual([
      '~ the title or the notes of annex 1 say "Hilfe" where it said "Zusammenarbeit"; read whether they narrow an entry, then update AROUND_THE_TABLE',
    ]);
  });

  it("fails when a footnote comes in, whether to a condition, to the title or to a note", async () => {
    const note = "<authorialNote><p>Gilt nur bis 31. Dezember 2027</p></authorialNote>";
    for (const place of [" im privaten Bereich", "</heading><content>", " vorgesehenen Zusammen"]) {
      expect(await drifts(ordinance.replace(place, `${note}${place}`))).toEqual([
        expect.stringContaining('"[Gilt nur bis 31. Dezember 2027]" where it said nothing'),
      ]);
    }
  });

  it("fails on a name it does not know and an entry given twice", async () => {
    expect(await drifts(withRow(row("Weltpostverein") + row("Malta*")))).toEqual([
      '? "Weltpostverein": annex 1 lists it, and it names no country Bounda knows; if it is one, add its German name to FADP_ALIASES',
      "! Malta (MT): annex 1 lists it more than once",
    ]);
  });

  it("fails with its own message on an answer it cannot read", async () => {
    const message =
      "Switzerland's adequacy list could not be read: its XML is not of the version of 2025-12-01. Open https://www.fedlex.admin.ch/eli/cc/2022/568/de by hand and update .github/scripts/adequacy/fedlex.ts if its answer changed.";
    expect(await check("<!DOCTYPE html>")).toEqual({
      failed: true,
      lines: [`::error title=Fedlex unreadable::${message}`],
      summary: `## Switzerland's adequacy list\n\n${message}\n`,
    });
  });

  it("leaves a failure to fetch the ordinance to its caller", async () => {
    const failure = new Error("the server answered 503");
    await expect(check(ordinance, { readOrdinance: () => Promise.reject(failure) })).rejects.toBe(
      failure,
    );
  });
});

describe("fadpFetchFailed", () => {
  it("fails with the reason an answer could not be fetched", () => {
    const message =
      "Switzerland's adequacy list could not be checked: x could not be fetched: the server answered 503.";
    expect(fadpFetchFailed("x could not be fetched: the server answered 503")).toEqual({
      failed: true,
      lines: [`::error title=Fedlex unreachable::${message}`],
      summary: `## Switzerland's adequacy list\n\n${message}\n`,
    });
  });
});
