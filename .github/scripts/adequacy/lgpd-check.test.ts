import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkLgpd, lgpdFetchFailed } from "./lgpd-check.ts";
import { LGPD_EXPECTED } from "./lgpd-expected.ts";

const page = readFileSync(new URL("fixtures/lgpd/transfers.html", import.meta.url), "utf8");

const drifts = (html: string, expected = LGPD_EXPECTED): readonly string[] => {
  const { failed, lines } = checkLgpd({ html, expected });
  expect(failed).toBe(true);
  return lines.map((line) => line.replace("::error title=Brazilian adequacy list drifted::", ""));
};

const unread = (text: string): string =>
  `+ "${text}": the ANPD's page says it, and Bounda has not read it; if it recognises a country, or ends that, update LGPD_ADEQUATE_COUNTRIES and RECOGNITIONS, and add it to OTHER_SENTENCES otherwise`;

const gone = (text: string): string =>
  `- "${text}": in RECOGNITIONS or OTHER_SENTENCES, and the ANPD's page no longer says it`;

describe("checkLgpd", () => {
  it("passes on the page as Bounda knows it", () => {
    const line = `The ANPD's page on international transfers says of adequacy what it said, in ${LGPD_EXPECTED.sentences.size} sentences: LGPD_ADEQUATE_COUNTRIES matches it.`;
    expect(checkLgpd({ html: page, expected: LGPD_EXPECTED })).toEqual({
      failed: false,
      lines: [line],
      summary: `## Brazil's adequacy list\n\n${line}\n`,
    });
  });

  it("fails when the page lists another country", () => {
    const listed = page.replace("</main>", "<ul><li>Argentina</li></ul></main>");
    expect(drifts(listed)).toEqual([unread("Argentina")]);
  });

  it("fails when a sentence that recognises the European Union changes", () => {
    const [first = ""] = LGPD_EXPECTED.sentences.keys();
    expect(page).toContain(
      "a União Europeia foi considerada como organismo internacional adequado",
    );
    const joined = page.replace(
      "a União Europeia foi considerada",
      "a União Europeia e o Reino Unido foram considerados",
    );
    expect(drifts(joined)).toEqual([
      unread(
        first.replace(
          "a União Europeia foi considerada",
          "a União Europeia e o Reino Unido foram considerados",
        ),
      ),
      gone(first),
    ]);
  });

  it("passes when a sentence that says nothing of adequacy changes", () => {
    const reworded = page.replace("Para acesso a informações, denúncias", "Para denúncias");
    expect(reworded).not.toBe(page);
    expect(checkLgpd({ html: reworded, expected: LGPD_EXPECTED }).failed).toBe(false);
  });

  it("fails when Bounda's list and what the sentences recognise differ", () => {
    const { countries, sentences } = LGPD_EXPECTED;
    expect(
      drifts(page, { sentences, countries: [...countries.filter((code) => code !== "NO"), "CH"] }),
    ).toEqual([
      "+ Norway (NO): the ANPD recognises it, missing from LGPD_ADEQUATE_COUNTRIES",
      "- Switzerland (CH): in LGPD_ADEQUATE_COUNTRIES, and no sentence of the ANPD's page recognises it",
    ]);
  });

  it("shows the differences in the summary", () => {
    const listed = page.replace("</main>", "<p>Argentina</p></main>");
    expect(checkLgpd({ html: listed, expected: LGPD_EXPECTED }).summary).toBe(
      `## Brazil's adequacy list\n\nhttps://www.gov.br/anpd/pt-br/assuntos/assuntos-internacionais/transferencia-internacional-de-dados differs from Bounda's list:\n\n\`\`\`diff\n${unread("Argentina")}\n\`\`\`\n`,
    );
  });

  it("fails with its own message on a page served in its place", () => {
    const html = "<html><head><title>Just a moment...</title></head><body></body></html>";
    const message = `Brazil's adequacy list could not be read: it has 0 main elements, not one (received ${html.length} characters titled "Just a moment..."). Open https://www.gov.br/anpd/pt-br/assuntos/assuntos-internacionais/transferencia-internacional-de-dados by hand and update .github/scripts/adequacy/anpd.ts if the page changed.`;
    expect(checkLgpd({ html, expected: LGPD_EXPECTED })).toEqual({
      failed: true,
      lines: [`::error title=ANPD unreadable::${message}`],
      summary: `## Brazil's adequacy list\n\n${message}\n`,
    });
  });
});

describe("lgpdFetchFailed", () => {
  it("fails with the reason the page could not be fetched", () => {
    const message =
      "Brazil's adequacy list could not be checked: x could not be fetched: the server answered 503.";
    expect(lgpdFetchFailed("x could not be fetched: the server answered 503")).toEqual({
      failed: true,
      lines: [`::error title=ANPD unreachable::${message}`],
      summary: `## Brazil's adequacy list\n\n${message}\n`,
    });
  });
});
