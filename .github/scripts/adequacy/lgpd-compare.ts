// Holds what the ANPD's page says against the countries Bounda takes for adequate under
// the LGPD, and says each difference.
import type { CountryCode } from "../../../packages/core/src/modules/recipient.ts";
import { countryName } from "./entry.ts";

export interface LgpdExpected {
  readonly countries: readonly CountryCode[];
  // Every sentence of the page.
  readonly sentences: readonly string[];
  // Those of them that recognise a country, with the countries each does.
  readonly recognitions: Readonly<Record<string, readonly CountryCode[]>>;
}

export type LgpdDrift =
  | { readonly kind: "new-sentence"; readonly text: string }
  | { readonly kind: "missing-sentence"; readonly text: string }
  | { readonly kind: "added"; readonly country: CountryCode }
  | { readonly kind: "dropped"; readonly country: CountryCode };

export interface CompareLgpdArgs {
  // As `readTransfersPage` gives them.
  readonly sentences: readonly string[];
  readonly expected: LgpdExpected;
}

export interface CompareLgpdFunction {
  (args: CompareLgpdArgs): readonly LgpdDrift[];
}

export interface DescribeLgpdDriftFunction {
  (drift: LgpdDrift): string;
}

export const compareLgpd: CompareLgpdFunction = ({ sentences, expected }) => {
  const drifts: LgpdDrift[] = [];
  const recognised = new Set<CountryCode>();
  for (const text of sentences) {
    if (!expected.sentences.includes(text)) drifts.push({ kind: "new-sentence", text });
    const countries = Object.hasOwn(expected.recognitions, text) ? expected.recognitions[text] : [];
    for (const country of countries ?? []) recognised.add(country);
  }
  for (const text of expected.sentences) {
    if (!sentences.includes(text)) drifts.push({ kind: "missing-sentence", text });
  }
  const listed = new Set(expected.countries);
  for (const country of recognised) {
    if (!listed.has(country)) drifts.push({ kind: "added", country });
  }
  for (const country of listed) {
    if (!recognised.has(country)) drifts.push({ kind: "dropped", country });
  }
  return drifts;
};

const labelOf = (country: CountryCode): string => `${countryName(country)} (${country})`;

export const describeLgpdDrift: DescribeLgpdDriftFunction = (drift) => {
  switch (drift.kind) {
    case "new-sentence":
      return `+ "${drift.text}": the ANPD's page says it, and lgpd-page.txt does not; add it there, and if it recognises a country, or ends or narrows that, update LGPD_ADEQUATE_COUNTRIES and LGPD_RECOGNITIONS`;
    case "missing-sentence":
      return `- "${drift.text}": in lgpd-page.txt, and the ANPD's page no longer says it; take it out of there, and if it recognised a country, update LGPD_ADEQUATE_COUNTRIES and LGPD_RECOGNITIONS`;
    case "added":
      return `+ ${labelOf(drift.country)}: the ANPD recognises it, missing from LGPD_ADEQUATE_COUNTRIES`;
    case "dropped":
      return `- ${labelOf(drift.country)}: in LGPD_ADEQUATE_COUNTRIES, and no sentence of the ANPD's page recognises it`;
  }
};
