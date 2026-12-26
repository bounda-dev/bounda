// What legislation.gov.uk holds behind `UK_ADEQUATE_COUNTRIES` and `UK_PARTIAL_ADEQUACY`, as Bounda
// last read it. Update it with them when the law changes.
import { type CountryCode, EEA_COUNTRIES } from "../../../packages/core/src/modules/recipient.ts";
import {
  UK_ADEQUATE_COUNTRIES,
  UK_PARTIAL_ADEQUACY,
  type UkPartiallyAdequateCountry,
} from "../../../packages/core/src/modules/uk-transfer.ts";
import type { UkExpected } from "./uk-compare.ts";

export const UK_DECIDED_COUNTRIES: readonly CountryCode[] = [
  ...UK_ADEQUATE_COUNTRIES,
  ...(Object.keys(UK_PARTIAL_ADEQUACY) as UkPartiallyAdequateCountry[]),
];

// The days the text of paragraphs 4 and 5 of Schedule 21 in force today dates from: any amendment
// moves them. Paragraph 4's of 2026 names article 45A of the UK GDPR where it said section 17A.
export const PARAGRAPHS_SINCE: UkExpected["since"] = { "4": "2026-02-05", "5": "2020-12-31" };

// The paragraphs beside them in Part 3 of the Schedule, which name no country.
export const OTHER_PARAGRAPHS: readonly string[] = ["6", "7", "8", "9", "10", "11", "12"];

// The European decisions paragraph 5 keeps, by CELEX number. They are the ones of 2020, so one the
// European Union replaces later stays here as it is.
export const UK_KEPT_DECISIONS: Readonly<Record<string, CountryCode>> = {
  "32000D0518": "CH",
  "32002D0002": "CA",
  "32003D0490": "AR",
  "32003D0821": "GG",
  "32004D0411": "IM",
  "32008D0393": "JE",
  "32010D0146": "FO",
  "32010D0625": "AD",
  "32011D0061": "IL",
  "32012D0484": "UY",
  "32013D0065": "NZ",
  "32019D0419": "JP",
};

// The other lettered items of paragraph 5, word for word, with the countries each names by itself.
export const UK_ITEMS: Readonly<Record<string, readonly CountryCode[]>> = {
  "an EEA state": EEA_COUNTRIES,
  Gibraltar: ["GI"],
  "a Union institution, body, office or agency set up by, or on the basis of, the Treaty on the European Union, the Treaty on the Functioning of the European Union or the Euratom Treaty":
    [],
  "an equivalent institution, body, office or agency set up by, or on the basis of, the Treaties establishing the European Economic Area":
    [],
  "a third country which is the subject of a decision listed in sub-paragraph (2), other than a decision that, immediately before IP completion day, had been repealed or was suspended":
    [],
  "a third country, territory or sector within a third country or international organisation which is the subject of an adequacy decision made by the European Commission before IP completion day on the basis of Article 45(3) of the EU GDPR, other than a decision that, immediately before IP completion day, had been repealed or was suspended":
    [],
  "transfers from the European Union (or the European Community) or the European Economic Area, or":
    [],
  "transfers to which the EU GDPR applies": [],
};

// The regulations that approve transfers to a country, by their path on legislation.gov.uk.
export const UK_REGULATIONS: UkExpected["regulations"] = {
  "uksi/2022/1213": {
    country: "KR",
    title: "The Data Protection (Adequacy) (Republic of Korea) Regulations 2022",
  },
  "uksi/2023/1028": {
    country: "US",
    title: "The Data Protection (Adequacy) (United States of America) Regulations 2023",
  },
};

// Instruments the searches find that approve no transfer, with what each does.
export const UK_OTHER_INSTRUMENTS: Readonly<Record<string, string>> = {
  "uksi/2022/1174":
    "amends legislation after the Health and Social Care Act (Northern Ireland) 2022",
  "uksi/2026/386": "amends legislation after the Data (Use and Access) Act 2025",
};

// Effects on Schedule 21 or on the regulations that change nothing Bounda says, by their
// `EffectId`, with what each does.
export const UK_SEEN_EFFECTS: Readonly<Record<string, string>> = {};

export const UK_EXPECTED: UkExpected = {
  countries: UK_DECIDED_COUNTRIES,
  since: PARAGRAPHS_SINCE,
  otherParagraphs: OTHER_PARAGRAPHS,
  decisions: UK_KEPT_DECISIONS,
  items: UK_ITEMS,
  regulations: UK_REGULATIONS,
  otherInstruments: UK_OTHER_INSTRUMENTS,
  seenEffects: UK_SEEN_EFFECTS,
};
