import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UnreadableSourceError } from "./eurlex.ts";
import {
  effectsUrl,
  readEffects,
  readInstruments,
  readSchedule,
  SCHEDULE_URL,
  SEARCH_URLS,
} from "./uk-legislation.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`fixtures/uk/${name}`, import.meta.url), "utf8");

const schedule = fixture("schedule-21.xml");
const search = fixture("search-1.xml");

const feed = (total: number, ...entries: readonly string[]): string =>
  `<feed><openSearch:totalResults>${total}</openSearch:totalResults>${entries.join("")}</feed>`;

const effect = (attributes: string): string =>
  `<entry><id>x</id><content><ukm:Effect ${attributes}><ukm:AffectedTitle/></ukm:Effect></content></entry>`;

const REVOKED =
  'EffectId="key-1" Type="revoked" AffectedProvisions="Regulations" AffectingURI="http://www.legislation.gov.uk/id/uksi/2027/5"';

describe("the addresses", () => {
  it("search by title and by the powers that approve transfers, whole", () => {
    expect(SEARCH_URLS.map((url) => Object.fromEntries(new URL(url).searchParams))).toEqual([
      { title: "adequacy", "results-count": "100" },
      { text: '45A "UK GDPR"', "results-count": "100" },
      { text: '17A "UK GDPR"', "results-count": "100" },
    ]);
    for (const url of [SCHEDULE_URL, ...SEARCH_URLS]) {
      expect(new URL(url).origin).toBe("https://www.legislation.gov.uk");
    }
    expect(effectsUrl("uksi/2022/1213")).toBe(
      "https://www.legislation.gov.uk/changes/affected/uksi/2022/1213/data.feed?results-count=100",
    );
  });
});

describe("readSchedule", () => {
  it("reads the lettered items in force, the day they date from, and nothing pending on them", () => {
    const { since, paragraphs, items, unapplied } = readSchedule(schedule);
    expect(since).toEqual({ "4": "2026-02-05", "5": "2020-12-31" });
    expect(paragraphs).toEqual(["4", "5", "6", "7", "8", "9", "10", "11", "12"]);
    expect(items).toHaveLength(20);
    expect(items.slice(0, 2)).toEqual(["an EEA state", "Gibraltar"]);
    expect(items[6]).toMatch(
      /^Commission Decision 2000\/518\/EC of 26th July 2000 .* Switzerland$/,
    );
    expect(items[17]).toMatch(/^Commission Implementing Decision \(EU\) 2019\/419 .* Japan under/);
    expect(schedule).toContain("<ukm:UnappliedEffect ");
    expect(unapplied).toEqual([]);
  });

  it("tells an effect on Schedule 21 the text does not show yet, and not one on another", () => {
    const pending = (provisions: string) =>
      readSchedule(
        schedule.replace(
          /AffectedProvisions="Sch\. 7 para\. 20A"/,
          `AffectedProvisions="${provisions}"`,
        ),
      ).unapplied;
    expect(pending("Sch. 21 para. 5(2)(i)")).toEqual([
      {
        id: "effect-2",
        type: "inserted",
        provisions: "Sch. 21 para. 5(2)(i)",
        by: "uksi/2026/1291",
      },
    ]);
    for (const provisions of [
      "Act",
      "Sch. 21",
      "Schs. 19-21",
      "Sch. 20-22",
      "Schs. 3, 21",
      "s. 9 Sch. 20 21",
    ]) {
      expect(pending(provisions)).toHaveLength(1);
    }
    for (const provisions of ["Sch. 2 para. 21", "Schs. 1-20", "Sch. 22-24", "s. 21", "Pt. 5-7"]) {
      expect(pending(provisions)).toEqual([]);
    }
  });

  it("leaves out a repealed item, which the site writes as dots", () => {
    const items = readSchedule(
      schedule.replace(/>Gibraltar;</, ">. . . . . . . . . . . . . . . .<"),
    ).items;
    expect(items).toHaveLength(19);
    expect(items).not.toContain("Gibraltar");
  });

  it("refuses an answer without the paragraph or its day", () => {
    expect(() => readSchedule("<html>Just a moment</html>")).toThrow(
      new UnreadableSourceError("it holds no paragraph 4 of Schedule 21"),
    );
    expect(() => readSchedule(schedule.replace(' id="schedule-21-paragraph-5"', ""))).toThrow(
      new UnreadableSourceError("it holds no paragraph 5 of Schedule 21"),
    );
    expect(() =>
      readSchedule(schedule.replace(/(<P1 [^>]*) RestrictStartDate="[^"]*"/, "$1")),
    ).toThrow(/^it holds a tag without RestrictStartDate: <P1 /);
    expect(() =>
      readSchedule(schedule.replace(/(<P1group [^>]*) RestrictStartDate="[^"]*"/, "$1")),
    ).toThrow(/^it holds a tag without RestrictStartDate: <P1group /);
  });
});

describe("readInstruments", () => {
  it("reads the path and the title of each instrument a search finds", () => {
    const instruments = readInstruments(search);
    expect(instruments).toHaveLength(5);
    expect(instruments).toContainEqual({
      path: "uksi/2022/1213",
      title: "The Data Protection (Adequacy) (Republic of Korea) Regulations 2022",
    });
  });

  it("decodes the entities of a title", () => {
    const entry =
      "<entry><id>http://www.legislation.gov.uk/id/uksi/2027/1</id><title>A &amp; B&#8217;s &#x22;C&quot;\n D &unknown;</title></entry>";
    expect(readInstruments(feed(1, entry))).toEqual([
      { path: "uksi/2027/1", title: 'A & B’s "C" D &unknown;' },
    ]);
  });

  it("refuses a feed that is cut, empty, or no feed", () => {
    const refusals: readonly (readonly [string, string])[] = [
      [search.replace(">5</openSearch", ">6</openSearch"), "it holds 5 of the 6 results it counts"],
      [feed(0), "its search finds no instrument"],
      ["", "it is no feed that counts its results"],
      [feed(1, "<entry><title>T</title></entry>"), "it holds an entry without id"],
      [
        feed(1, "<entry><id>http://www.legislation.gov.uk/id/uksi/2027/1</id></entry>"),
        "it holds an entry without title",
      ],
      [
        feed(1, "<entry><id>https://elsewhere.example/id/uksi/2027/1</id><title>T</title></entry>"),
        'it holds "https://elsewhere.example/id/uksi/2027/1", no address of legislation',
      ],
    ];
    for (const [body, message] of refusals) {
      expect(() => readInstruments(body)).toThrow(new UnreadableSourceError(message));
    }
  });
});

describe("readEffects", () => {
  it("reads that nothing has changed the regulations", () => {
    expect(readEffects(fixture("changes-uksi-2022-1213.xml"))).toEqual([]);
    expect(readEffects(fixture("changes-uksi-2023-1028.xml"))).toEqual([]);
  });

  it("reads each effect, whatever the order of its attributes", () => {
    const reversed = REVOKED.split(/ (?=[A-Z])/)
      .reverse()
      .join(" ");
    const read = { id: "key-1", type: "revoked", provisions: "Regulations", by: "uksi/2027/5" };
    expect(readEffects(feed(2, effect(REVOKED), effect(reversed)))).toEqual([read, read]);
  });

  it("refuses an entry that tells no effect, and an effect without its type", () => {
    expect(() => readEffects(feed(1, "<entry><id>x</id></entry>"))).toThrow(
      new UnreadableSourceError("it tells 0 of its 1 effects"),
    );
    expect(() => readEffects(feed(1, effect('EffectId="key-1"')))).toThrow(
      /^it holds a tag without Type: /,
    );
  });
});
