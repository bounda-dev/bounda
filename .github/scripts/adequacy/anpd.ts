// Reads the page of the ANPD, Brazil's data protection authority, on international transfers, where
// it undertakes to list the countries it recognises (Resolution CD/ANPD 19/2024, annex I, article
// 31). It gives no list yet: it says in prose, more than once, whom it has recognised. So this reads
// every sentence that could say so, by its words alone, never by class or structure.
import { COUNTRY_CODES } from "../../../packages/core/src/modules/recipient.ts";
import { UnreadableSourceError } from "./eurlex.ts";
import { textOf } from "./xml.ts";

// The Portuguese page: the ANPD's own list of resolutions left number 32 out for all of 2026.
export const TRANSFERS_URL =
  "https://www.gov.br/anpd/pt-br/assuntos/assuntos-internacionais/transferencia-internacional-de-dados";

export interface ReadTransfersPageFunction {
  // Each sentence once, in the order of the page.
  (html: string): readonly string[];
}

const portugueseNames = new Intl.DisplayNames(["pt-BR"], { type: "region" });

const COUNTRY_NAMES = COUNTRY_CODES.filter((code) => code !== "BR").map(
  // "Mianmar (Birmânia)" is Mianmar.
  (code) => (portugueseNames.of(code) ?? code).replace(/ \(.*\)$/, ""),
);

const NAMES_A_COUNTRY = new RegExp(`(?<!\\p{L})(?:${COUNTRY_NAMES.join("|")})(?!\\p{L})`, "u");

// A recognition, or its end, says so in these words, names a country or cites its resolution.
const couldRecognise = (sentence: string): boolean =>
  /adequa[dç]|reconhec|revog/i.test(sentence) ||
  /resoluç(?:ão|ões)\b.*\d/i.test(sentence) ||
  NAMES_A_COUNTRY.test(sentence);

const BLOCK =
  /<\/?(?:blockquote|br|dd|div|dl|dt|h[1-6]|li|ol|p|table|tbody|td|th|thead|tr|ul)\b[^>]*>/gi;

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
    .filter(couldRecognise);
  if (sentences.length === 0) {
    throw new UnreadableSourceError("it says nothing of adequacy");
  }
  return [...new Set(sentences)];
};
