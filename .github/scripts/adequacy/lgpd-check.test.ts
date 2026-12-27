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
  `+ "${text}": the ANPD's page says it, and lgpd-page.txt does not; add it there, and if it recognises a country, or ends or narrows that, update LGPD_ADEQUATE_COUNTRIES and LGPD_RECOGNITIONS`;

const gone = (text: string): string =>
  `- "${text}": in lgpd-page.txt, and the ANPD's page no longer says it; take it out of there, and if it recognised a country, update LGPD_ADEQUATE_COUNTRIES and LGPD_RECOGNITIONS`;

describe("checkLgpd", () => {
  it("passes on the page as Bounda knows it", () => {
    const line = `The ANPD's page on international transfers says what it said, in ${LGPD_EXPECTED.sentences.length} sentences: LGPD_ADEQUATE_COUNTRIES matches it.`;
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
    const [first = ""] = Object.keys(LGPD_EXPECTED.recognitions);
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

  it("fails when a decision is suspended in a sentence of its own", () => {
    const suspended = page.replace("</main>", "<p>A decisão foi suspensa.</p></main>");
    expect(drifts(suspended)).toEqual([unread("A decisão foi suspensa.")]);
  });

  it("passes when the markup changes and the words do not", () => {
    const html = page
      .replace(/ (?:class|style|id|role)="[^"]*"/g, "")
      .replace(/<a [^>]*>|<\/a>/g, "")
      .replace(/<(\/?)(?:div|h3|p)\b/g, "<$1section")
      .replace(/\n/g, "");
    expect(html).not.toBe(page);
    expect(checkLgpd({ html, expected: LGPD_EXPECTED }).failed).toBe(false);
  });

  it("holds the sentences that recognise a country as the page has them", () => {
    const { recognitions, sentences } = LGPD_EXPECTED;
    expect(Object.keys(recognitions)).toHaveLength(3);
    for (const sentence of Object.keys(recognitions)) expect(sentences).toContain(sentence);
  });

  it("fails when Bounda's list and what the sentences recognise differ", () => {
    const { countries } = LGPD_EXPECTED;
    expect(
      drifts(page, {
        ...LGPD_EXPECTED,
        countries: [...countries.filter((code) => code !== "NO"), "CH"],
      }),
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

  it("takes another page of the site for unreadable", () => {
    const { failed, lines } = checkLgpd({
      html: "<title>ANPD</title><main><h1>Transferência Internacional de Dados</h1><p>Página não encontrada</p></main>",
      expected: LGPD_EXPECTED,
    });
    expect(failed).toBe(true);
    expect(lines).toEqual([
      expect.stringMatching(
        /^::error title=ANPD unreadable::.* it has 1 of the 93 sentences the page had \(received \d+ characters titled "ANPD"\)\./,
      ),
    ]);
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
