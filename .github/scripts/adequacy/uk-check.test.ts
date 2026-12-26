import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { type CheckUkArgs, checkUk, ukFetchFailed } from "./uk-check.ts";
import { UK_EXPECTED } from "./uk-expected.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`fixtures/uk/${name}`, import.meta.url), "utf8");

const schedule = fixture("schedule-21.xml");
const [byTitle = "", by45A = "", by17A = ""] = [1, 2, 3].map((n) => fixture(`search-${n}.xml`));
const effects = {
  "uksi/2022/1213": fixture("changes-uksi-2022-1213.xml"),
  "uksi/2023/1028": fixture("changes-uksi-2023-1028.xml"),
};

const check = (changes: Partial<CheckUkArgs> = {}) =>
  checkUk({
    schedule,
    searches: [byTitle, by45A, by17A],
    effects,
    expected: UK_EXPECTED,
    ...changes,
  });

const drifts = (changes: Partial<CheckUkArgs>): readonly string[] => {
  const { failed, lines } = check(changes);
  expect(failed).toBe(true);
  return lines.map((line) => line.replace("::error title=UK adequacy list drifted::", ""));
};

const PARAGRAPH = "paragraph 5 of Schedule 21 to the Data Protection Act 2018";
const LISTS = "UK_ADEQUATE_COUNTRIES or UK_PARTIAL_ADEQUACY";

const withInstrument = (feed: string, path: string, title: string): string =>
  feed
    .replace(
      /<openSearch:totalResults>(\d+)/,
      (_, n) => `<openSearch:totalResults>${Number(n) + 1}`,
    )
    .replace(
      "</feed>",
      `<entry><id>http://www.legislation.gov.uk/id/${path}</id><title>${title}</title></entry></feed>`,
    );

const effect = (type: string): string =>
  `<feed><openSearch:totalResults>1</openSearch:totalResults><entry><ukm:Effect EffectId="key-1" Type="${type}" AffectedProvisions="Regulations" AffectingURI="http://www.legislation.gov.uk/id/uksi/2027/5"></ukm:Effect></entry></feed>`;

describe("checkUk", () => {
  it("passes on the law as Bounda knows it, saying what it read", () => {
    const line =
      "legislation.gov.uk has paragraphs 4 and 5 of Schedule 21 to the Data Protection Act 2018 as they were on 2026-02-05 and 2020-12-31, uksi/2022/1213 and uksi/2023/1028 unchanged, and no other instrument that may approve transfers: UK_ADEQUATE_COUNTRIES and UK_PARTIAL_ADEQUACY match them.";
    expect(check()).toEqual({
      failed: false,
      lines: [line],
      summary: `## The United Kingdom's adequacy list\n\n${line}\n`,
    });
  });

  it("fails when the paragraph drops a decision, naming its country", () => {
    const amended = schedule
      .replace(/(id="schedule-21-paragraph-5"[^>]*RestrictStartDate=")[^"]*/, "$12027-03-01")
      .replace(/<P3 [^>]*id="schedule-21-paragraph-5-2-i"[\s\S]*?<\/P3>/, "");
    expect(drifts({ schedule: amended })).toEqual([
      `! ${PARAGRAPH}: its text dates from 2027-03-01, not from 2020-12-31; read what changed, then set PARAGRAPHS_SINCE`,
      `- Israel (IL): in ${LISTS}, and nothing in the United Kingdom's law makes it adequate`,
    ]);
  });

  it("fails when paragraph 4, which makes those countries adequate, changes alone", () => {
    const amended = schedule.replace(/(<P1group [^>]*RestrictStartDate=")[^"]*/, "$12027-03-01");
    expect(drifts({ schedule: amended })).toEqual([
      "! paragraph 4 of Schedule 21 to the Data Protection Act 2018: its text dates from 2027-03-01, not from 2026-02-05; read what changed, then set PARAGRAPHS_SINCE",
    ]);
  });

  it("fails when the Schedule has a new paragraph beside them", () => {
    const added = schedule.replace("</Part>", '<P1 id="schedule-21-paragraph-5A"></P1></Part>');
    expect(drifts({ schedule: added })).toEqual([
      "+ paragraph 5A of Schedule 21 to the Data Protection Act 2018: it is new; if it makes a country adequate, or no longer so, read it as paragraph 5 is, and name it in OTHER_PARAGRAPHS otherwise",
    ]);
  });

  it("fails when the paragraph names something else, or stops naming what it did", () => {
    expect(drifts({ schedule: schedule.replace(">Gibraltar;<", ">Kenya;<") })).toEqual([
      `+ "Kenya": ${PARAGRAPH} says it, and neither UK_KEPT_DECISIONS nor UK_ITEMS has it`,
      `- "Gibraltar": in UK_ITEMS, and ${PARAGRAPH} no longer says it`,
      `- Gibraltar (GI): in ${LISTS}, and nothing in the United Kingdom's law makes it adequate`,
    ]);
  });

  it("fails when the paragraph is about to change", () => {
    const pending = schedule.replace('"Sch. 7 para. 20A"', '"Sch. 21 para. 5"');
    expect(drifts({ schedule: pending })).toEqual([
      '! Schedule 21 to the Data Protection Act 2018: uksi/2026/1291 has an effect on it, "inserted" (Sch. 21 para. 5); read it, and name effect-2 in UK_SEEN_EFFECTS if it changes nothing Bounda says',
    ]);
  });

  it("fails when regulations are revoked or amended, unless the effect was seen", () => {
    const revoked = { ...effects, "uksi/2022/1213": effect("revoked") };
    expect(drifts({ effects: revoked })).toEqual([
      '! uksi/2022/1213: uksi/2027/5 has an effect on it, "revoked" (Regulations); read it, and name key-1 in UK_SEEN_EFFECTS if it changes nothing Bounda says',
    ]);
    const seen = { ...UK_EXPECTED, seenEffects: { "key-1": "renames a regulator" } };
    expect(check({ effects: revoked, expected: seen }).failed).toBe(false);
  });

  it("fails when the site marks regulations revoked in their title, or finds them no more", () => {
    const korea = "(Republic of Korea) Regulations 2022";
    const revoke = (feed: string) => feed.replace(korea, `${korea} (revoked)`);
    expect(drifts({ searches: [byTitle, by45A, by17A].map(revoke) })).toEqual([
      `- uksi/2022/1213 The Data Protection (Adequacy) ${korea}: legislation.gov.uk now titles it "The Data Protection (Adequacy) ${korea} (revoked)"; if it was revoked, drop its country from UK_PARTIAL_ADEQUACY and it from UK_REGULATIONS`,
    ]);
    expect(drifts({ searches: [by45A] })).toEqual([
      `- uksi/2022/1213 The Data Protection (Adequacy) ${korea}: no search of legislation.gov.uk finds it; check that it is in force`,
      "- uksi/2023/1028 The Data Protection (Adequacy) (United States of America) Regulations 2023: no search of legislation.gov.uk finds it; check that it is in force",
    ]);
  });

  it("fails on a new instrument whatever its title, once however many searches find it", () => {
    const add = (feed: string) =>
      withInstrument(
        feed,
        "uksi/2027/9",
        "The Data Protection (Transfers to Kenya) Regulations 2027",
      );
    expect(drifts({ searches: [byTitle, add(by45A), add(by17A)] })).toEqual([
      `+ uksi/2027/9 The Data Protection (Transfers to Kenya) Regulations 2027: it may approve transfers; if it does, add its country to ${LISTS} and it to UK_REGULATIONS, and name it in UK_OTHER_INSTRUMENTS otherwise`,
    ]);
  });

  it("passes over instruments for law enforcement and those older than the power", () => {
    const law = withInstrument(
      byTitle,
      "uksi/2027/9",
      "The Data Protection (Law Enforcement) (Adequacy) (Kenya) Regulations 2027",
    );
    const old = withInstrument(by45A, "uksi/2020/9", "The Elections Regulations 2020");
    expect(check({ searches: [law, old, by17A] }).failed).toBe(false);
    const first = withInstrument(by45A, "uksi/2021/9", "The Elections Regulations 2021");
    expect(check({ searches: [byTitle, first, by17A] }).failed).toBe(true);
  });

  it("fails when Bounda's lists and the law name different countries", () => {
    const countries = [...UK_EXPECTED.countries.filter((code) => code !== "CH"), "BR" as const];
    const result = check({ expected: { ...UK_EXPECTED, countries } });
    expect(result.summary).toBe(
      `## The United Kingdom's adequacy list\n\nlegislation.gov.uk differs from Bounda's list:\n\n\`\`\`diff\n+ Switzerland (CH): adequate in the United Kingdom, missing from ${LISTS}\n- Brazil (BR): in ${LISTS}, and nothing in the United Kingdom's law makes it adequate\n\`\`\`\n`,
    );
  });

  it("fails on an answer it cannot read, saying which and where to fix it", () => {
    const unreadable = (source: string) =>
      `::error title=legislation.gov.uk unreadable::The United Kingdom's adequacy list could not be read, ${source}. Open it by hand and update .github/scripts/adequacy/uk-legislation.ts if its answer changed.`;
    expect(check({ schedule: "" }).lines).toEqual([
      unreadable("Schedule 21: it holds no paragraph 4 of Schedule 21"),
    ]);
    expect(check({ searches: [byTitle, ""] }).lines).toEqual([
      unreadable("search 2 of SEARCH_URLS: it is no feed that counts its results"),
    ]);
    expect(check({ effects: { "uksi/2022/1213": "" } })).toMatchObject({
      failed: true,
      lines: [unreadable("the changes to uksi/2022/1213: it is no feed that counts its results")],
    });
  });
});

describe("ukFetchFailed", () => {
  it("fails with the reason an answer could not be fetched", () => {
    const message =
      "The United Kingdom's adequacy list could not be checked: x could not be fetched: the server answered 503.";
    expect(ukFetchFailed("x could not be fetched: the server answered 503")).toEqual({
      failed: true,
      lines: [`::error title=legislation.gov.uk unreachable::${message}`],
      summary: `## The United Kingdom's adequacy list\n\n${message}\n`,
    });
  });
});
