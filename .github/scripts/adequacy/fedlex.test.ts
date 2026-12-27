import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UnreadableSourceError } from "./eurlex.ts";
import { readAnnex, VERSIONS_URL, versionInForce } from "./fedlex.ts";

const fixture = (name: string): string =>
  readFileSync(new URL(`fixtures/fadp/${name}`, import.meta.url), "utf8");

const versions = fixture("versions.json");
const ordinance = fixture("ordinance.xml");

const XML = "https://fedlex.data.admin.ch/ordinance.xml";

interface Row {
  readonly from?: string;
  readonly until?: string;
  readonly xml?: string;
}

const answer = (...rows: readonly Row[]): string =>
  JSON.stringify({
    head: { vars: ["version", "from", "until", "xml"] },
    results: {
      bindings: rows.map((row) =>
        Object.fromEntries(Object.entries(row).map(([name, value]) => [name, { value }])),
      ),
    },
  });

const unreadable = (message: string) => new UnreadableSourceError(message);

describe("VERSIONS_URL", () => {
  it("asks for every version of the ordinance, with its XML in German", () => {
    const query = new URL(VERSIONS_URL).searchParams.get("query");
    expect(query).toContain("jolux:isMemberOf <https://fedlex.data.admin.ch/eli/cc/2022/568>");
    expect(query).toContain("language/DEU>");
    expect(query).toContain("user-format/xml>");
  });
});

describe("versionInForce", () => {
  it("is the one whose days hold today, its first and its last included", () => {
    const from = (today: string) => versionInForce(versions, today).from;
    expect(from("2026-12-27")).toBe("2025-12-01");
    expect(from("2025-12-01")).toBe("2025-12-01");
    expect(from("2025-11-30")).toBe("2025-04-01");
    expect(from("2024-01-01")).toBe("2024-01-01");
  });

  it("is the one in force, not one published ahead", () => {
    const body = answer(
      { from: "2025-12-01", until: "2027-02-28", xml: XML },
      { from: "2027-03-01", xml: `${XML}?next` },
    );
    expect(versionInForce(body, "2027-02-28")).toEqual({ from: "2025-12-01", url: XML });
    expect(versionInForce(body, "2027-03-01")).toEqual({ from: "2027-03-01", url: `${XML}?next` });
  });

  it("refuses an answer with none in force, as when another ordinance replaces it", () => {
    const body = answer({ from: "2025-12-01", until: "2027-02-28", xml: XML });
    expect(() => versionInForce(body, "2027-03-01")).toThrow(
      unreadable(
        "no version of the ordinance is in force on 2027-03-01: another may have replaced it",
      ),
    );
  });

  it("refuses an answer with more than one in force", () => {
    const body = answer({ from: "2025-12-01", xml: XML }, { from: "2026-03-01", xml: XML });
    expect(() => versionInForce(body, "2026-12-27")).toThrow(
      unreadable("it has 2 files in force on 2026-12-27, from 2025-12-01 and 2026-03-01"),
    );
  });

  it("refuses the version in force without its XML, never falling back on an older one", () => {
    const body = answer(
      { from: "2025-04-01", until: "2025-11-30", xml: XML },
      { from: "2025-12-01" },
    );
    expect(() => versionInForce(body, "2026-12-27")).toThrow(
      unreadable("the version of 2025-12-01 has no XML in German"),
    );
  });

  it("refuses a day that is no date, an address outside Fedlex and what is no answer", () => {
    expect(() => versionInForce(answer({ from: "1.12.2025" }), "2026-12-27")).toThrow(
      unreadable('it dates a version "1.12.2025", no date'),
    );
    const elsewhere = answer({ from: "2025-12-01", xml: "https://fedlex.data.admin.ch.example/" });
    expect(() => versionInForce(elsewhere, "2026-12-27")).toThrow(
      unreadable(
        "the XML of the version of 2025-12-01 is at https://fedlex.data.admin.ch.example/, not on Fedlex",
      ),
    );
    expect(() => versionInForce("<html>", "2026-12-27")).toThrow(UnreadableSourceError);
  });
});

describe("readAnnex", () => {
  const version = { from: "2025-12-01", url: XML };
  const read = (xml: string) => readAnnex(xml, version);

  it("gives each entry less its asterisks, with the words beside it and their footnotes", () => {
    const { entries } = read(ordinance);
    expect(entries).toHaveLength(44);
    expect(entries[0]).toEqual({ name: "Deutschland", condition: "" });
    const conditions = entries.filter(({ condition }) => condition !== "");
    expect(conditions.map(({ name }) => name)).toEqual(["Kanada", "Vereinigte Staaten"]);
    expect(conditions[0]?.condition).toContain(
      "vom 13. April 2000 [Der Text des kanadischen Bundesgesetzes ist abrufbar",
    );
  });

  it("gives what the annex says around its table", () => {
    expect(read(ordinance).around).toMatch(
      /^Anhang 1 \[Bereinigt gemäss .*\] \(Art\. 8 Abs\. 1\) Staaten, .* Datenschutz \* Die Beurteilung .* nicht mit ein\.$/,
    );
  });

  it("gives the same words however the link of a footnote is set", () => {
    const tight = ordinance.replace(/\s*<\/ref>\./g, "</ref>.");
    expect(tight).not.toBe(ordinance);
    expect(read(tight)).toEqual(read(ordinance));
  });

  it("reads an empty cell written as one tag", () => {
    const closed = ordinance.replace(/<td>\s*<\/td>/g, "<td/>");
    expect(read(closed)).toEqual(read(ordinance));
  });

  it("refuses the XML of another version", () => {
    expect(() => readAnnex(ordinance, { ...version, from: "2027-03-01" })).toThrow(
      unreadable("its XML is not of the version of 2027-03-01"),
    );
  });

  it("refuses an ordinance without annex 1, or one whose annex is no table of entries", () => {
    expect(() => read(ordinance.replaceAll("annex_1/", "annex_3/"))).toThrow(
      unreadable("its XML holds 0 annexes 1, not one"),
    );
    expect(() => read(ordinance.replace("</table>", "</table><table></table>"))).toThrow(
      unreadable("annex 1 holds 2 tables, not one"),
    );
    expect(() => read(ordinance.replace(/(<table\b[^>]*>)[\s\S]*<\/table>/, "$1</table>"))).toThrow(
      unreadable("the table of annex 1 has no row"),
    );
  });

  it("refuses a second annex 1, which would go unread", () => {
    const annex = /<component>[\s\S]*?<\/component>/.exec(ordinance)?.[0] ?? "";
    expect(() => read(ordinance.replace("</components>", `${annex}</components>`))).toThrow(
      unreadable("its XML holds 2 annexes 1, not one"),
    );
  });

  it("refuses what stands in the table outside its rows and their cells", () => {
    const inTable = (added: string) => () =>
      read(ordinance.replace("</table>", `${added}</table>`));
    expect(inTable("<caption>Nur Private</caption>")).toThrow(
      unreadable('annex 1 has something between its rows: "<caption>Nur Private</caption>"'),
    );
    expect(inTable("<tr><td>45</td><td>Japan</td><td/>")).toThrow(
      unreadable('annex 1 has something between its rows: "<tr><td>45</td><td>Japan</td><td/>"'),
    );
    expect(inTable("<tr><td>45</td><td>Japan</td><td/><th>Nur Private</th></tr>")).toThrow(
      unreadable('annex 1 has something between its cells: "<th>Nur Private</th>"'),
    );
  });

  it("passes over what is commented out", () => {
    const { entries } = read(ordinance.replace(/<tr>[\s\S]*?<\/tr>/, "<!--$&-->"));
    expect(entries).toHaveLength(43);
  });

  it("takes a footnote for a condition, and refuses one on a name", () => {
    const note = "<authorialNote><p>Nur Private</p></authorialNote>";
    const added = (cells: string) =>
      read(ordinance.replace("</table>", `<tr>${cells}</tr></table>`)).entries.at(-1);
    expect(added(`<td>45</td><td>Japan</td><td>${note}</td>`)).toEqual({
      name: "Japan",
      condition: "[Nur Private]",
    });
    expect(() => added(`<td>45</td><td>Japan***${note}</td><td/>`)).toThrow(
      unreadable(
        'annex 1 has a row that is no number, name and condition: ["45","Japan*** [Nur Private]",""]',
      ),
    );
  });

  it("refuses a row that is no number, name and condition", () => {
    const withRow = (cells: string) => ordinance.replace("</table>", `<tr>${cells}</tr></table>`);
    const message = "annex 1 has a row that is no number, name and condition:";
    expect(() => read(withRow("<td>45</td><td>Japan</td>"))).toThrow(
      unreadable(`${message} ["45","Japan"]`),
    );
    expect(() => read(withRow("<td>45</td><td>*</td><td/>"))).toThrow(
      unreadable(`${message} ["45","*",""]`),
    );
    expect(() => read(ordinance.replace("Malta*<", "Malta****<"))).toThrow(
      unreadable(`${message} ["30","Malta****",""]`),
    );
    expect(() => read(withRow("<td>Japan</td><td>Japan</td><td/>"))).toThrow(
      unreadable(`${message} ["Japan","Japan",""]`),
    );
  });
});
