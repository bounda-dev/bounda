// Holds what the ANPD's page says of adequacy against the countries Bounda takes for adequate under
// the LGPD, and says each difference.
import type { CountryCode } from "../../../packages/core/src/modules/recipient.ts";
import { countryName } from "./entry.ts";

export interface LgpdExpected {
  readonly countries: readonly CountryCode[];
  // Every sentence of the page that could recognise a country, with those it does.
  readonly sentences: ReadonlyMap<string, readonly CountryCode[]>;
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
    const countries = expected.sentences.get(text);
    if (countries === undefined) drifts.push({ kind: "new-sentence", text });
    for (const country of countries ?? []) recognised.add(country);
  }
  for (const text of expected.sentences.keys()) {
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
      return `+ "${drift.text}": the ANPD's page says it, and Bounda has not read it; if it recognises a country, or ends that, update LGPD_ADEQUATE_COUNTRIES and RECOGNITIONS, and add it to OTHER_SENTENCES otherwise`;
    case "missing-sentence":
      return `- "${drift.text}": in RECOGNITIONS or OTHER_SENTENCES, and the ANPD's page no longer says it`;
    case "added":
      return `+ ${labelOf(drift.country)}: the ANPD recognises it, missing from LGPD_ADEQUATE_COUNTRIES`;
    case "dropped":
      return `- ${labelOf(drift.country)}: in LGPD_ADEQUATE_COUNTRIES, and no sentence of the ANPD's page recognises it`;
  }
};
