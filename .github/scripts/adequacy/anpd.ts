// Reads the page of the ANPD, Brazil's data protection authority, on international transfers, where
// it undertakes to list the countries it recognises. It gives no list yet: it says in prose, more
// than once, whom it has recognised. Nothing tells beforehand in what words it will recognise
// another, or suspend or narrow a decision, so every sentence of the page is read and none left out.
import { UnreadableSourceError } from "./eurlex.ts";
import { textOf } from "./xml.ts";

// The Portuguese page. The ANPD's own list of resolutions is no source: in December 2026 it still
// left out number 32, of January, which recognises the European Union.
export const TRANSFERS_URL =
  "https://www.gov.br/anpd/pt-br/assuntos/assuntos-internacionais/transferencia-internacional-de-dados";

export interface ReadTransfersPageFunction {
  // Each sentence once, in the order of the page.
  (html: string): readonly string[];
}

const BLOCK =
  /<\/?(?:article|blockquote|br|button|dd|details|div|dl|dt|footer|h[1-6]|header|li|ol|p|section|summary|table|tbody|td|th|thead|tr|ul)\b[^>]*>/gi;

// "n. 32/2026" and "art. 13" end no sentence: what follows them is no capital letter.
const SENTENCE_END = /(?<=[.!?])\s+(?=\p{Lu})/u;

export const readTransfersPage: ReadTransfersPageFunction = (html) => {
  const mains = [
    ...html
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, "")
      .matchAll(/<main\b[^>]*>([\s\S]*?)<\/main>/gi),
  ];
  const [[, main = ""] = []] = mains;
  if (mains.length !== 1) {
    throw new UnreadableSourceError(`it has ${mains.length} main elements, not one`);
  }
  const sentences = main
    .split(BLOCK)
    .flatMap((block) => textOf(block).split(SENTENCE_END))
    .filter((sentence) => sentence !== "");
  return [...new Set(sentences)];
};
