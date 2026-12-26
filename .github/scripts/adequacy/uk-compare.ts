// Holds what legislation.gov.uk says against the countries Bounda takes for adequate under the UK
// GDPR, and says each difference.
import type { CountryCode } from "../../../packages/core/src/modules/recipient.ts";
import { countryName } from "./entry.ts";
import {
  type Effect,
  type Instrument,
  PARAGRAPHS,
  type ParagraphNumber,
  type Schedule,
} from "./uk-legislation.ts";

export interface UkRegulations {
  readonly country: CountryCode;
  readonly title: string;
}

export interface UkExpected {
  readonly countries: readonly CountryCode[];
  readonly since: Schedule["since"];
  readonly otherParagraphs: readonly string[];
  // By CELEX number.
  readonly decisions: Readonly<Record<string, CountryCode>>;
  readonly items: Readonly<Record<string, readonly CountryCode[]>>;
  // By their path on legislation.gov.uk, as the instruments below.
  readonly regulations: Readonly<Record<string, UkRegulations>>;
  readonly otherInstruments: Readonly<Record<string, string>>;
  readonly seenEffects: Readonly<Record<string, string>>;
}

export type UkDrift =
  | {
      readonly kind: "amended";
      readonly paragraph: ParagraphNumber;
      readonly since: string;
      readonly expected: string;
    }
  | { readonly kind: "new-paragraph"; readonly paragraph: string }
  | { readonly kind: "unknown-item"; readonly text: string }
  | { readonly kind: "missing-item"; readonly text: string }
  | { readonly kind: "added"; readonly country: CountryCode }
  | { readonly kind: "dropped"; readonly country: CountryCode }
  | { readonly kind: "effect"; readonly on: string; readonly effect: Effect }
  | { readonly kind: "unseen"; readonly path: string; readonly title: string }
  | {
      readonly kind: "retitled";
      readonly path: string;
      readonly title: string;
      readonly expected: string;
    }
  | { readonly kind: "new-instrument"; readonly path: string; readonly title: string };

export interface CompareUkArgs {
  readonly schedule: Schedule;
  // What every search found.
  readonly instruments: readonly Instrument[];
  // The effects on each of the regulations, by their path.
  readonly effects: Readonly<Record<string, readonly Effect[]>>;
  readonly expected: UkExpected;
}

export interface CompareUkFunction {
  (args: CompareUkArgs): readonly UkDrift[];
}

export interface DescribeUkDriftFunction {
  (drift: UkDrift): string;
}

// Section 17A, the first power to approve transfers, came into force on 31 December 2020. An older
// instrument the searches find only mentions it, in text amended since.
const FIRST_YEAR = 2021;

const SCHEDULE = "Schedule 21 to the Data Protection Act 2018";

const celexOf = (item: string): string | undefined => {
  const [, year, number] =
    /^Commission (?:Implementing )?Decision (?:\(EU\) )?(\d{4})\/(\d{1,4})\b/.exec(item) ?? [];
  return year === undefined || number === undefined
    ? undefined
    : `3${year}D${number.padStart(4, "0")}`;
};

const own = <Value>(record: Readonly<Record<string, Value>>, key: string): Value | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined;

const couldApprove = ({ path, title }: Instrument): boolean =>
  Number(path.split("/")[1]) >= FIRST_YEAR && !title.includes("(Law Enforcement)");

export const compareUk: CompareUkFunction = ({ schedule, instruments, effects, expected }) => {
  const drifts: UkDrift[] = [];
  for (const paragraph of PARAGRAPHS) {
    const since = schedule.since[paragraph];
    if (since !== expected.since[paragraph]) {
      drifts.push({ kind: "amended", paragraph, since, expected: expected.since[paragraph] });
    }
  }
  const known = new Set<string>([...PARAGRAPHS, ...expected.otherParagraphs]);
  for (const paragraph of schedule.paragraphs) {
    if (!known.has(paragraph)) drifts.push({ kind: "new-paragraph", paragraph });
  }
  const named = new Set<CountryCode>();
  for (const text of schedule.items) {
    const celex = celexOf(text);
    const decided = celex === undefined ? undefined : own(expected.decisions, celex);
    const countries = decided === undefined ? own(expected.items, text) : [decided];
    if (countries === undefined) drifts.push({ kind: "unknown-item", text });
    for (const country of countries ?? []) named.add(country);
  }
  for (const text of Object.keys(expected.items)) {
    if (!schedule.items.includes(text)) drifts.push({ kind: "missing-item", text });
  }
  const pending = (on: string, found: readonly Effect[]): void => {
    for (const effect of found) {
      if (own(expected.seenEffects, effect.id) === undefined) {
        drifts.push({ kind: "effect", on, effect });
      }
    }
  };
  pending(SCHEDULE, schedule.unapplied);

  const found = new Map(instruments.map((instrument) => [instrument.path, instrument]));
  for (const [path, { country, title }] of Object.entries(expected.regulations)) {
    named.add(country);
    const instrument = found.get(path);
    if (instrument === undefined) drifts.push({ kind: "unseen", path, title });
    else if (instrument.title !== title) {
      drifts.push({ kind: "retitled", path, title: instrument.title, expected: title });
    }
    pending(path, effects[path] ?? []);
  }
  for (const instrument of found.values()) {
    const seen =
      own(expected.regulations, instrument.path) ?? own(expected.otherInstruments, instrument.path);
    if (seen === undefined && couldApprove(instrument)) {
      drifts.push({ kind: "new-instrument", ...instrument });
    }
  }

  const listed = new Set(expected.countries);
  for (const country of named) {
    if (!listed.has(country)) drifts.push({ kind: "added", country });
  }
  for (const country of listed) {
    if (!named.has(country)) drifts.push({ kind: "dropped", country });
  }
  return drifts;
};

const LISTS = "UK_ADEQUATE_COUNTRIES or UK_PARTIAL_ADEQUACY";

const labelOf = (country: CountryCode): string => `${countryName(country)} (${country})`;

export const describeUkDrift: DescribeUkDriftFunction = (drift) => {
  switch (drift.kind) {
    case "amended":
      return `! paragraph ${drift.paragraph} of ${SCHEDULE}: its text dates from ${drift.since}, not from ${drift.expected}; read what changed, then set PARAGRAPHS_SINCE`;
    case "new-paragraph":
      return `+ paragraph ${drift.paragraph} of ${SCHEDULE}: it is new; if it makes a country adequate, or no longer so, read it as paragraph 5 is, and name it in OTHER_PARAGRAPHS otherwise`;
    case "unknown-item":
      return `+ "${drift.text}": paragraph 5 of ${SCHEDULE} says it, and neither UK_KEPT_DECISIONS nor UK_ITEMS has it`;
    case "missing-item":
      return `- "${drift.text}": in UK_ITEMS, and paragraph 5 of ${SCHEDULE} no longer says it`;
    case "added":
      return `+ ${labelOf(drift.country)}: adequate in the United Kingdom, missing from ${LISTS}`;
    case "dropped":
      return `- ${labelOf(drift.country)}: in ${LISTS}, and nothing in the United Kingdom's law makes it adequate`;
    case "effect":
      return `! ${drift.on}: ${drift.effect.by} has an effect on it, "${drift.effect.type}" (${drift.effect.provisions}); read it, and name ${drift.effect.id} in UK_SEEN_EFFECTS if it changes nothing Bounda says`;
    case "unseen":
      return `- ${drift.path} ${drift.title}: no search of legislation.gov.uk finds it; check that it is in force`;
    case "retitled":
      return `- ${drift.path} ${drift.expected}: legislation.gov.uk now titles it "${drift.title}"; if it was revoked, drop its country from UK_PARTIAL_ADEQUACY and it from UK_REGULATIONS`;
    case "new-instrument":
      return `+ ${drift.path} ${drift.title}: it may approve transfers; if it does, add its country to ${LISTS} and it to UK_REGULATIONS, and name it in UK_OTHER_INSTRUMENTS otherwise`;
  }
};
