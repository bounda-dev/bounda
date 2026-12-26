import { describeNames } from "../../config/ports.ts";
import { ConfigurationError } from "../../contracts/errors.ts";
import {
  AUTOMATED_DECISION_GROUNDS,
  type AutomatedDecisionGround,
} from "../../modules/personal-data.ts";
import { SPECIAL_CATEGORY_KINDS } from "../../modules/personal-data-kind.ts";
import {
  RECOGNISED_LEGITIMATE_INTERESTS,
  SCHEDULE_1_PART_1,
  SCHEDULE_1_PART_2,
  SCHEDULE_1_PART_3,
  type Schedule1Condition,
  UK_CRIMINAL_DATA_AUTHORITIES,
  UK_LEGAL_BASES,
  UK_SPECIAL_CATEGORY_CONDITIONS,
  UK_SUBSTANTIAL_PUBLIC_INTERESTS,
  type UkCriminalDataAuthority,
  type UkLegalBasis,
  type UkSpecialCategoryCondition,
} from "../../modules/uk-gdpr.ts";
import {
  ARCHIVAL,
  type DeclaredValues,
  erasureExemptionsOf,
  heldAmong,
  readCategoryOf,
  serves,
} from "./declaration.ts";
import type { CategoryUnder, LawReading } from "./law.ts";

export type UkGdprValues = DeclaredValues<
  UkLegalBasis,
  UkSpecialCategoryCondition,
  UkCriminalDataAuthority
>;

export type UkGdprReading = LawReading<"uk-gdpr", UkGdprValues, AutomatedDecisionGround | null>;

const SPECIAL: ReadonlyMap<string, Schedule1Condition> = new Map(
  Object.entries({ ...SCHEDULE_1_PART_1, ...SCHEDULE_1_PART_2 }),
);
// Parts 1 and 2 hold no word of part 3's.
const CRIMINAL: ReadonlyMap<string, Schedule1Condition> = new Map([
  ...SPECIAL,
  ...Object.entries(SCHEDULE_1_PART_3),
]);

export interface Schedule1Function {
  (word: string): Schedule1Condition | null;
}

// What Schedule 1 to the Data Protection Act 2018 asks of a condition of article 9(2), and of an
// authority of article 10: `null` for one it asks nothing of.
export const specialUnderSchedule1: Schedule1Function = (condition) =>
  SPECIAL.get(condition) ?? null;
export const criminalUnderSchedule1: Schedule1Function = (authority) =>
  CRIMINAL.get(authority) ?? null;

const readShared = readCategoryOf({
  bases: UK_LEGAL_BASES,
  conditions: UK_SPECIAL_CATEGORY_CONDITIONS,
  authorities: UK_CRIMINAL_DATA_AUTHORITIES,
  research: "84B",
});

export const ukGdprReadCategory: UkGdprReading["readCategory"] = (args) => {
  const values = readShared(args);
  const { special, criminal } = values;
  const { holds, processedFor, at } = args;
  const schedule = special === null ? null : specialUnderSchedule1(special.condition);
  const only = schedule?.only ?? null;
  const beyond =
    only === null
      ? []
      : heldAmong(holds, SPECIAL_CATEGORY_KINDS).filter((kind) => !only.includes(kind));
  if (schedule !== null && only !== null && beyond.length > 0) {
    throw new ConfigurationError(
      `${at} holds ${describeNames(beyond)} on "${special?.condition}", a condition for ${describeNames(only)} alone (Data Protection Act 2018, schedule 1, paragraph ${schedule.paragraph}): give another condition, or hold them in a category of their own`,
    );
  }
  if (
    criminal?.authority === "archiving-research-or-statistics" &&
    !serves(processedFor, ARCHIVAL)
  ) {
    throw new ConfigurationError(
      `${at} holds criminal data under archiving-research-or-statistics and must name the purpose of article 84B it serves in processedFor, one of ${describeNames(ARCHIVAL)}`,
    );
  }
  const exemptions = erasureExemptionsOf(values);
  if (criminal?.authority === "consent" && exemptions.length > 0) {
    throw new ConfigurationError(
      `${at} is kept past a forgetting (${exemptions.join(", ")}), and cannot rest its criminal data on consent, which a withdrawal ends`,
    );
  }
  return values;
};

type Category = CategoryUnder<UkGdprValues>;

// Whether the person gave explicit consent to all of it: special categories of data are on theirs,
// whatever the basis.
const isConsented = ({ basis, special }: Category): boolean =>
  special === null ? basis === "consent" : special.condition === "explicit-consent";

const isRecognised = ({ basis }: Category): boolean =>
  RECOGNISED_LEGITIMATE_INTERESTS.some((interest) => interest === basis);

const isForPublicInterest = (condition: UkSpecialCategoryCondition): boolean =>
  UK_SUBSTANTIAL_PUBLIC_INTERESTS.some((interest) => interest === condition);

export const ukGdprTakesGround: UkGdprReading["takesGround"] = (categories) =>
  categories.some(({ special }) => special !== null);

// Article 22B. It asks nothing of a decision on no special categories of data, but that it rests on
// no recognised legitimate interest.
export const ukGdprReadDecision: UkGdprReading["readDecision"] = ({ ground, categories, at }) => {
  const recognised = categories.find(isRecognised);
  if (recognised !== undefined) {
    throw new ConfigurationError(
      `${at} decides on "${recognised.name}", which is on ${recognised.basis}; no decision is made by automated means alone on data processed on a recognised legitimate interest (article 22B(4))`,
    );
  }
  if (!ukGdprTakesGround(categories)) {
    if (ground === undefined) return null;
    throw new ConfigurationError(
      `${at} gives a ground, while it decides on no special categories of data, which alone need one (article 22B): leave ground out`,
    );
  }
  const word = AUTOMATED_DECISION_GROUNDS.find((known) => known === ground);
  if (word === undefined) {
    throw new ConfigurationError(
      `${at} decides on special categories of data and must name its ground, one of ${describeNames(AUTOMATED_DECISION_GROUNDS)}`,
    );
  }
  if (word === "explicit-consent") {
    const unconsented = categories.find((category) => !isConsented(category));
    if (unconsented !== undefined) {
      throw new ConfigurationError(
        `${at} is on explicit-consent and decides on "${unconsented.name}", which the person did not consent to; article 22B(2) asks for consent to all the data it decides on: consent for its basis, or explicit-consent for the condition of its special categories of data`,
      );
    }
    return word;
  }
  const unallowed = categories.find(
    ({ special }) => special !== null && !isForPublicInterest(special.condition),
  );
  if (unallowed !== undefined) {
    throw new ConfigurationError(
      `${at} is on ${word} and decides on special categories of data of "${unallowed.name}", processed on "${unallowed.special?.condition}"; article 22B(3) allows it only on a condition of substantial public interest, one of ${describeNames(UK_SUBSTANTIAL_PUBLIC_INTERESTS)}`,
    );
  }
  return word;
};
