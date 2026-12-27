import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { readTransfersPage } from "./anpd.ts";

const page = readFileSync(new URL("fixtures/lgpd/transfers.html", import.meta.url), "utf8");

const read = (main: string): readonly string[] =>
  readTransfersPage(`<html><body><main id="x">${main}</main></body></html>`);

describe("readTransfersPage", () => {
  it("reads each of the three places the page says whom the ANPD has recognised in", () => {
    const recognised = readTransfersPage(page).filter((text) => text.includes("União Europeia"));
    expect(recognised).toEqual([
      expect.stringMatching(/^Até o momento, a União Europeia .* Resolução nº 32\/2026\.$/),
      expect.stringMatching(/^Até o momento, a União Europeia .* Resolução n\. 32\/2026\.$/),
      expect.stringMatching(/^Quanto à emissão de Decisão de Adequação, .* n\. 32\/2026\.$/),
    ]);
  });

  it("keeps a sentence that speaks of adequacy, names a country or cites a resolution", () => {
    const sentences = [
      "Países com nível adequado",
      "A decisão foi revogada.",
      "O Conselho reconheceu outra organização.",
      "Argentina",
      "Mianmar",
      "Resolução nº 40, de 3 de março de 2027",
    ];
    expect(read(sentences.map((text) => `<li>${text}</li>`).join(""))).toEqual(sentences);
  });

  it("leaves out the rest, Brazil and a name inside a word included", () => {
    expect(
      read(
        "<p>É adequado.</p><p>A lei do Brasil. Fale com o canal. Um peruano. A Resolução visa.</p>",
      ),
    ).toEqual(["É adequado."]);
  });

  it("parts sentences by blocks and by their end, never at an abbreviation", () => {
    expect(
      read(
        "<div><span>Decisões de <b>adequação</b></span></div>É adequado (art. 13), n. 32/2026.\n Outro é\u00a0adequado?<br/>Adequado",
      ),
    ).toEqual([
      "Decisões de adequação",
      "É adequado (art. 13), n. 32/2026.",
      "Outro é adequado?",
      "Adequado",
    ]);
  });

  it("gives a sentence the page repeats once", () => {
    expect(read("<p>É adequado.</p><p>É adequado.</p>")).toEqual(["É adequado."]);
  });

  it("reads nothing outside the main element, nor in a comment or a script", () => {
    expect(
      readTransfersPage(
        "<p>Adequado 1</p><!-- <main>Adequado 2</main> --><main><script>Adequado 3</script><p>Adequado 4</p></main><p>Adequado 5</p>",
      ),
    ).toEqual(["Adequado 4"]);
  });

  it("refuses a page without one main element, or that says nothing of adequacy", () => {
    expect(() => readTransfersPage("<html><body>Just a moment</body></html>")).toThrow(
      "it has 0 main elements, not one",
    );
    expect(() => readTransfersPage("<main>Adequado</main><main></main>")).toThrow(
      "it has 2 main elements, not one",
    );
    expect(() => read("<p>Página não encontrada</p>")).toThrow("it says nothing of adequacy");
  });
});
