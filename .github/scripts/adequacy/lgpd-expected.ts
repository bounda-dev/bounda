// What the ANPD's page on international transfers says behind `LGPD_ADEQUATE_COUNTRIES`, as Bounda
// last read it, in Portuguese. Update it with them when the page changes.
import { readFileSync } from "node:fs";
import { LGPD_ADEQUATE_COUNTRIES } from "../../../packages/core/src/modules/lgpd-transfer.ts";
import { type CountryCode, EEA_COUNTRIES } from "../../../packages/core/src/modules/recipient.ts";
import type { LgpdExpected } from "./lgpd-compare.ts";

// Every sentence of the page, one a line.
const PAGE = readFileSync(new URL("lgpd-page.txt", import.meta.url), "utf8");

// Those that recognise a country. Resolution CD/ANPD 32/2026 recognises the European Union as an
// international organisation, and its article 1 takes in Iceland, Liechtenstein and Norway.
export const LGPD_RECOGNITIONS: Readonly<Record<string, readonly CountryCode[]>> = {
  "Até o momento, a União Europeia foi considerada como organismo internacional adequado pelo Conselho Diretor da ANPD por meio da publicação da Resolução nº 32/2026.":
    EEA_COUNTRIES,
  "Até o momento, a União Europeia foi considerada como organismo internacional adequado pelo Conselho Diretor da ANPD por meio da publicação da Resolução n. 32/2026.":
    EEA_COUNTRIES,
  "Quanto à emissão de Decisão de Adequação, a União Europeia foi considerada como organismo internacional adequado pelo Conselho Diretor da ANPD por meio da publicação da Resolução n. 32/2026.":
    EEA_COUNTRIES,
};

export const LGPD_EXPECTED: LgpdExpected = {
  countries: LGPD_ADEQUATE_COUNTRIES,
  sentences: PAGE.trimEnd().split("\n"),
  recognitions: LGPD_RECOGNITIONS,
};
