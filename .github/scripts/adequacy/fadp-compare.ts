// Holds annex 1 to the Swiss Data Protection Ordinance against the countries Bounda takes for
// adequate under the FADP, and says each difference.
import type { CountryCode } from "../../../packages/core/src/modules/recipient.ts";
import { countryName, type NameIndex, readEntry } from "./entry.ts";
import type { Annex } from "./fedlex.ts";

export interface FadpExpected {
  // Those the annex names, whole or in part.
  readonly countries: readonly CountryCode[];
  // The words beside each entry that has some.
  readonly conditions: Readonly<Partial<Record<CountryCode, string>>>;
  readonly around: string;
}

export type FadpDrift =
  | { readonly kind: "unknown"; readonly name: string; readonly condition: string }
  | { readonly kind: "duplicate"; readonly country: CountryCode }
  | { readonly kind: "added"; readonly country: CountryCode; readonly condition: string }
  | { readonly kind: "dropped"; readonly country: CountryCode }
  | {
      readonly kind: "condition";
      readonly country: CountryCode;
      readonly listed: string;
      readonly expected: string;
    }
  | { readonly kind: "around"; readonly listed: string; readonly expected: string };

export interface CompareFadpArgs {
  readonly annex: Annex;
  readonly index: NameIndex;
  readonly expected: FadpExpected;
}

export interface CompareFadpFunction {
  (args: CompareFadpArgs): readonly FadpDrift[];
}

export interface DescribeFadpDriftFunction {
  (drift: FadpDrift): string;
}

export const compareFadp: CompareFadpFunction = ({ annex, index, expected }) => {
  const drifts: FadpDrift[] = [];
  const seen = new Set<CountryCode>();
  for (const { name, condition: beside } of annex.entries) {
    const entry = readEntry(name, index);
    if (entry.kind !== "country") {
      drifts.push({ kind: "unknown", name, condition: beside });
      continue;
    }
    // Words after the name, in its own cell, say whom the entry covers as those beside it do.
    const condition = [entry.scope, beside].filter((words) => words !== "").join(" ");
    const country = entry.code;
    if (seen.has(country)) {
      drifts.push({ kind: "duplicate", country });
      continue;
    }
    seen.add(country);
    const known = expected.conditions[country] ?? "";
    if (!expected.countries.includes(country)) drifts.push({ kind: "added", country, condition });
    else if (condition !== known) {
      drifts.push({ kind: "condition", country, listed: condition, expected: known });
    }
  }
  for (const country of expected.countries) {
    if (!seen.has(country)) drifts.push({ kind: "dropped", country });
  }
  if (annex.around !== expected.around) {
    drifts.push({ kind: "around", listed: annex.around, expected: expected.around });
  }
  return drifts;
};

const labelOf = (country: CountryCode): string => `${countryName(country)} (${country})`;

const beside = (condition: string): string => (condition === "" ? "" : `, with "${condition}"`);

// The conditions run to a thousand characters: only the words that differ tell what changed.
const change = (listed: string, expected: string): string => {
  const now = listed.split(" ");
  const before = expected.split(" ");
  const shortest = Math.min(now.length, before.length);
  let start = 0;
  while (start < shortest && now[start] === before[start]) start += 1;
  let end = 0;
  while (end < shortest - start && now.at(-1 - end) === before.at(-1 - end)) end += 1;
  const differing = (words: readonly string[]): string => {
    const text = words.slice(start, words.length - end).join(" ");
    return text === "" ? "nothing" : `"${text}"`;
  };
  return `${differing(now)} where it said ${differing(before)}`;
};

export const describeFadpDrift: DescribeFadpDriftFunction = (drift) => {
  switch (drift.kind) {
    case "unknown":
      return `? "${drift.name}"${beside(drift.condition)}: annex 1 lists it, and it names no country Bounda knows; if it is one, add its German name to FADP_ALIASES`;
    case "duplicate":
      return `! ${labelOf(drift.country)}: annex 1 lists it more than once`;
    case "added":
      return `+ ${labelOf(drift.country)}${beside(drift.condition)}: annex 1 lists it, missing from ${drift.condition === "" ? "FADP_ADEQUATE_COUNTRIES, or in FADP_TERRITORIES as one it does not name" : "FADP_PARTIAL_ADEQUACY"}`;
    case "dropped":
      return `- ${labelOf(drift.country)}: in FADP_ADEQUATE_COUNTRIES or FADP_PARTIAL_ADEQUACY, and annex 1 no longer lists it`;
    case "condition":
      return `~ ${labelOf(drift.country)}: beside its name annex 1 says ${change(drift.listed, drift.expected)}; read whom its entry covers, then update FADP_CONDITIONS, and FADP_ADEQUATE_COUNTRIES or FADP_PARTIAL_ADEQUACY with it`;
    case "around":
      return `~ the title or the notes of annex 1 say ${change(drift.listed, drift.expected)}; read whether they narrow an entry, then update AROUND_THE_TABLE`;
  }
};
