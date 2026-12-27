// Reads text out of XML without a parser: its entities decoded and, for `textOf`, its tags left out
// and its white space collapsed.
export interface DecodeFunction {
  (text: string): string;
}

export interface TextOfFunction {
  (xml: string): string;
}

const ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  quot: '"',
};

export const decode: DecodeFunction = (text) =>
  text.replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (entity, decimal, hex, name) => {
    if (decimal !== undefined) return String.fromCodePoint(Number(decimal));
    if (hex !== undefined) return String.fromCodePoint(Number.parseInt(hex, 16));
    return ENTITIES[name] ?? entity;
  });

export const textOf: TextOfFunction = (xml) =>
  decode(xml.replace(/<[^>]*>/g, ""))
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
