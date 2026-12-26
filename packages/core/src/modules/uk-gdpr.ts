import type { LegalRegime } from "./data-location.ts";
import type { ExportedErasureExemption, GdprWithholding, PersonalDataRight } from "./gdpr.ts";
import type {
  AutomatedDecisionGround,
  LegalBasis,
  SpecialCategoryCondition,
} from "./personal-data.ts";
import type { SpecialCategoryKind } from "./personal-data-kind.ts";
import type { UkPartialAdequacy, UkStoreSafeguard } from "./uk-transfer.ts";

/**
 * A recognised legitimate interest, the lawful basis of article 6(1)(ea) of the UK GDPR, by the
 * condition of its Annex 1 that is met: disclosing data to whoever asks for it for a task in the
 * public interest (`recognised-disclosure-for-public-task`, paragraph 1), national security, public
 * security and defence (`recognised-security-or-defence`, 2), an emergency
 * (`recognised-emergency`, 3), detecting, investigating or preventing crime (`recognised-crime`, 5)
 * and safeguarding a vulnerable person (`recognised-safeguarding`, 6). The person may object to it
 * (article 21(1)), and no category outlives a forgetting for it.
 */
export type RecognisedLegitimateInterest =
  | "recognised-disclosure-for-public-task"
  | "recognised-security-or-defence"
  | "recognised-emergency"
  | "recognised-crime"
  | "recognised-safeguarding";

/**
 * Every recognised legitimate interest, in the order of Annex 1 to the UK GDPR.
 */
export const RECOGNISED_LEGITIMATE_INTERESTS: readonly RecognisedLegitimateInterest[] = [
  "recognised-disclosure-for-public-task",
  "recognised-security-or-defence",
  "recognised-emergency",
  "recognised-crime",
  "recognised-safeguarding",
];

/**
 * The lawful basis of processing a category of personal data under the UK GDPR, as its article 6(1)
 * names them: those of `LegalBasis`, where `legal-obligation` and `public-task` rest on the law of
 * the United Kingdom, and the recognised legitimate interests.
 */
export type UkLegalBasis = LegalBasis | RecognisedLegitimateInterest;

/**
 * Every lawful basis of the UK GDPR, in the order of its article 6(1).
 */
export const UK_LEGAL_BASES: readonly UkLegalBasis[] = [
  "consent",
  "contract",
  "legal-obligation",
  "vital-interests",
  "public-task",
  ...RECOGNISED_LEGITIMATE_INTERESTS,
  "legitimate-interests",
];

/**
 * The appropriate policy document a condition of Schedule 1 to the Data Protection Act 2018 asks
 * the controller to have, which is the app's to write: `exception` says when the condition does
 * without it, `null` when it never does.
 */
export interface UkPolicyDocument {
  readonly exception: string | null;
}

// A condition of Schedule 1: its paragraph, whether it asks for a policy document, and the special
// categories of data it is for, `null` when it is for any.
export interface Schedule1Condition {
  readonly paragraph: string;
  readonly policyDocument: UkPolicyDocument | null;
  readonly only: readonly SpecialCategoryKind[] | null;
}

type ConditionOf<
  Paragraph extends string,
  Kinds extends readonly SpecialCategoryKind[] | null = null,
> = {
  readonly paragraph: Paragraph;
  readonly policyDocument: UkPolicyDocument | null;
  readonly only: Kinds;
};

// Part 1: one for each point of article 9(2) that asks for a rule of law other than (g).
export const SCHEDULE_1_PART_1: {
  readonly "employment-and-social-protection": ConditionOf<"1">;
  readonly "health-or-social-care": ConditionOf<"2">;
  readonly "public-health": ConditionOf<"3">;
  readonly "archiving-research-or-statistics": ConditionOf<"4">;
} = {
  "employment-and-social-protection": {
    paragraph: "1",
    policyDocument: { exception: null },
    only: null,
  },
  "health-or-social-care": { paragraph: "2", policyDocument: null, only: null },
  "public-health": { paragraph: "3", policyDocument: null, only: null },
  "archiving-research-or-statistics": { paragraph: "4", policyDocument: null, only: null },
};

// Part 2: those of a substantial public interest, point (g).
export const SCHEDULE_1_PART_2: {
  readonly "statutory-or-government-purposes": ConditionOf<"6">;
  readonly "justice-or-parliament": ConditionOf<"7">;
  readonly "equality-monitoring": ConditionOf<
    "8",
    readonly ["ethnicity", "beliefs", "health", "health-ids", "sexuality"]
  >;
  readonly "senior-diversity": ConditionOf<"9", readonly ["ethnicity"]>;
  readonly "unlawful-acts": ConditionOf<"10">;
  readonly "protection-from-dishonesty": ConditionOf<"11">;
  readonly "regulatory-checks": ConditionOf<"12">;
  readonly "journalism-on-wrongdoing": ConditionOf<"13">;
  readonly "fraud-prevention": ConditionOf<"14">;
  readonly "terrorist-financing-or-money-laundering": ConditionOf<"15">;
  readonly "disability-or-condition-support": ConditionOf<
    "16",
    readonly ["ethnicity", "genetic", "biometric", "health", "health-ids", "sexuality"]
  >;
  readonly counselling: ConditionOf<"17">;
  readonly safeguarding: ConditionOf<"18">;
  readonly "economic-well-being": ConditionOf<"19", readonly ["health", "health-ids"]>;
  readonly insurance: ConditionOf<
    "20",
    readonly ["ethnicity", "beliefs", "union-membership", "genetic", "health", "health-ids"]
  >;
  readonly "occupational-pensions": ConditionOf<"21", readonly ["health", "health-ids"]>;
  readonly "political-parties": ConditionOf<"22", readonly ["political-views"]>;
  readonly "elected-representatives": ConditionOf<"23">;
  readonly "disclosure-to-elected-representatives": ConditionOf<"24">;
  readonly prisoners: ConditionOf<"25">;
  readonly "legal-judgments": ConditionOf<"26">;
  readonly "anti-doping": ConditionOf<"27">;
  readonly "sport-integrity": ConditionOf<"28">;
} = {
  "statutory-or-government-purposes": {
    paragraph: "6",
    policyDocument: { exception: null },
    only: null,
  },
  "justice-or-parliament": { paragraph: "7", policyDocument: { exception: null }, only: null },
  "equality-monitoring": {
    paragraph: "8",
    policyDocument: { exception: null },
    only: ["ethnicity", "beliefs", "health", "health-ids", "sexuality"],
  },
  "senior-diversity": {
    paragraph: "9",
    policyDocument: { exception: null },
    only: ["ethnicity"],
  },
  "unlawful-acts": {
    paragraph: "10",
    policyDocument: { exception: "disclosing the data to a competent authority" },
    only: null,
  },
  "protection-from-dishonesty": {
    paragraph: "11",
    policyDocument: { exception: null },
    only: null,
  },
  "regulatory-checks": { paragraph: "12", policyDocument: { exception: null }, only: null },
  "journalism-on-wrongdoing": { paragraph: "13", policyDocument: null, only: null },
  "fraud-prevention": { paragraph: "14", policyDocument: { exception: null }, only: null },
  "terrorist-financing-or-money-laundering": {
    paragraph: "15",
    policyDocument: { exception: null },
    only: null,
  },
  "disability-or-condition-support": {
    paragraph: "16",
    policyDocument: { exception: null },
    only: ["ethnicity", "genetic", "biometric", "health", "health-ids", "sexuality"],
  },
  counselling: { paragraph: "17", policyDocument: { exception: null }, only: null },
  safeguarding: { paragraph: "18", policyDocument: { exception: null }, only: null },
  "economic-well-being": {
    paragraph: "19",
    policyDocument: { exception: null },
    only: ["health", "health-ids"],
  },
  insurance: {
    paragraph: "20",
    policyDocument: { exception: null },
    only: ["ethnicity", "beliefs", "union-membership", "genetic", "health", "health-ids"],
  },
  "occupational-pensions": {
    paragraph: "21",
    policyDocument: { exception: null },
    only: ["health", "health-ids"],
  },
  "political-parties": {
    paragraph: "22",
    policyDocument: { exception: null },
    only: ["political-views"],
  },
  "elected-representatives": { paragraph: "23", policyDocument: { exception: null }, only: null },
  "disclosure-to-elected-representatives": {
    paragraph: "24",
    policyDocument: { exception: null },
    only: null,
  },
  prisoners: { paragraph: "25", policyDocument: { exception: null }, only: null },
  "legal-judgments": { paragraph: "26", policyDocument: { exception: null }, only: null },
  "anti-doping": {
    paragraph: "27",
    policyDocument: {
      exception: "disclosing the data to a body responsible for eliminating doping",
    },
    only: null,
  },
  "sport-integrity": { paragraph: "28", policyDocument: { exception: null }, only: null },
};

// Part 3: those for data on criminal convictions and offences alone.
export const SCHEDULE_1_PART_3: {
  readonly consent: ConditionOf<"29">;
  readonly "vital-interests": ConditionOf<"30">;
  readonly "not-for-profit-body": ConditionOf<"31">;
  readonly "made-public": ConditionOf<"32">;
  readonly "legal-claims": ConditionOf<"33">;
  readonly "judicial-acts": ConditionOf<"34">;
  readonly "indecency-offence-accounts": ConditionOf<"35">;
} = {
  consent: { paragraph: "29", policyDocument: null, only: null },
  "vital-interests": { paragraph: "30", policyDocument: null, only: null },
  "not-for-profit-body": { paragraph: "31", policyDocument: null, only: null },
  "made-public": { paragraph: "32", policyDocument: null, only: null },
  "legal-claims": { paragraph: "33", policyDocument: null, only: null },
  "judicial-acts": { paragraph: "34", policyDocument: null, only: null },
  "indecency-offence-accounts": {
    paragraph: "35",
    policyDocument: { exception: null },
    only: null,
  },
};

/**
 * A condition of Part 2 of Schedule 1 to the Data Protection Act 2018, one of which processing
 * special categories of data for a substantial public interest must meet in the United Kingdom
 * (section 10(3)). Some are for certain special categories alone, which the start holds the
 * category's `holds` to.
 */
export type UkSubstantialPublicInterest = keyof typeof SCHEDULE_1_PART_2;

/**
 * Every condition of Part 2 of Schedule 1, in the order of its paragraphs.
 */
export const UK_SUBSTANTIAL_PUBLIC_INTERESTS: readonly UkSubstantialPublicInterest[] = Object.keys(
  SCHEDULE_1_PART_2,
) as UkSubstantialPublicInterest[];

/**
 * The condition of article 9(2) of the UK GDPR a category processes special categories of data on:
 * those of `SpecialCategoryCondition`, but for `substantial-public-interest`, whose place each
 * condition of Part 2 of Schedule 1 to the Data Protection Act 2018 takes under its own name.
 */
export type UkSpecialCategoryCondition =
  | Exclude<SpecialCategoryCondition, "substantial-public-interest">
  | UkSubstantialPublicInterest;

/**
 * Every condition, in the order of article 9(2) of the UK GDPR, those of point (g) in the order of
 * Schedule 1.
 */
export const UK_SPECIAL_CATEGORY_CONDITIONS: readonly UkSpecialCategoryCondition[] = [
  "explicit-consent",
  "employment-and-social-protection",
  "vital-interests",
  "not-for-profit-body",
  "made-public",
  "legal-claims",
  ...UK_SUBSTANTIAL_PUBLIC_INTERESTS,
  "health-or-social-care",
  "public-health",
  "archiving-research-or-statistics",
];

/**
 * What a category declares under the UK GDPR when its `holds` names a kind article 9(1) calls
 * special: the condition it is processed on, besides its basis of article 6.
 */
export interface UkSpecialCategoryData {
  readonly condition: UkSpecialCategoryCondition;
}

// The conditions of a schedule's part that are for any data.
type Unlimited<Part extends { readonly [Name in keyof Part]: Schedule1Condition }> = {
  readonly [Name in keyof Part]: Part[Name]["only"] extends null ? Name : never;
}[keyof Part];

/**
 * What allows processing data on criminal convictions and offences in the United Kingdom (article
 * 10 of the UK GDPR, section 10(5) of the Data Protection Act 2018): the control of an
 * `official-authority`, or a condition of Schedule 1: one of Part 1; one of Part 2 that is not for
 * certain special categories alone, or `insurance`, which paragraph 37 frees of that limit; or one
 * of Part 3, `consent` (paragraph 29), `vital-interests` (30), `not-for-profit-body` (31),
 * `made-public` (32), `legal-claims` (33), `judicial-acts` (34) and `indecency-offence-accounts`
 * (35).
 */
export type UkCriminalDataAuthority =
  | "official-authority"
  | keyof typeof SCHEDULE_1_PART_1
  | Unlimited<typeof SCHEDULE_1_PART_2>
  | "insurance"
  | keyof typeof SCHEDULE_1_PART_3;

/**
 * Every authority: official authority, then the conditions in the order of Schedule 1.
 */
export const UK_CRIMINAL_DATA_AUTHORITIES: readonly UkCriminalDataAuthority[] = [
  "official-authority",
  ...(Object.keys(SCHEDULE_1_PART_1) as (keyof typeof SCHEDULE_1_PART_1)[]),
  ...UK_SUBSTANTIAL_PUBLIC_INTERESTS.filter(
    (name): name is Unlimited<typeof SCHEDULE_1_PART_2> | "insurance" =>
      SCHEDULE_1_PART_2[name].only === null || name === "insurance",
  ),
  ...(Object.keys(SCHEDULE_1_PART_3) as (keyof typeof SCHEDULE_1_PART_3)[]),
];

/**
 * What a category declares under the UK GDPR when its `holds` names `criminal-records`: the
 * authority it is processed under, besides its basis of article 6.
 */
export interface UkCriminalOffenceData {
  readonly authority: UkCriminalDataAuthority;
}

// The words of the UK GDPR's that rest on a rule of the law of the United Kingdom, by the field that
// gives them: what article 6(3) asks of a basis, points (b) and (g) to (j) of article 9(2) of a
// condition, and article 22B(3) of a ground.
export const UK_GDPR_NORMS: {
  readonly basis: readonly ["legal-obligation", "public-task"];
  readonly special: readonly (keyof typeof SCHEDULE_1_PART_1 | UkSubstantialPublicInterest)[];
  readonly ground: readonly ["law"];
} = {
  basis: ["legal-obligation", "public-task"],
  special: [
    ...(Object.keys(SCHEDULE_1_PART_1) as (keyof typeof SCHEDULE_1_PART_1)[]),
    ...UK_SUBSTANTIAL_PUBLIC_INTERESTS,
  ],
  ground: ["law"],
};

/**
 * The special categories of data a category holds, and what the UK GDPR says they are processed on.
 */
export interface UkSpecialCategories {
  readonly kinds: readonly [SpecialCategoryKind, ...SpecialCategoryKind[]];
  readonly condition: UkSpecialCategoryCondition;
  /**
   * The point of article 9(2) of the UK GDPR the condition is of.
   */
  readonly article: string;
  /**
   * The paragraph of Schedule 1 to the Data Protection Act 2018 the condition must meet too; `null`
   * for one the schedule asks nothing of.
   */
  readonly paragraph: string | null;
  /**
   * The appropriate policy document it asks for; `null` when it asks for none.
   */
  readonly policyDocument: UkPolicyDocument | null;
}

/**
 * What the UK GDPR says criminal data is processed under.
 */
export interface UkCriminalData {
  readonly authority: UkCriminalDataAuthority;
  /**
   * The paragraph of Schedule 1 to the Data Protection Act 2018 the authority is; `null` for
   * `official-authority`.
   */
  readonly paragraph: string | null;
  /**
   * The appropriate policy document it asks for; `null` when it asks for none.
   */
  readonly policyDocument: UkPolicyDocument | null;
}

/**
 * What the UK GDPR says of a category of personal data, as `bounda.personal-data.ts` declares it.
 */
export interface UkGdprCategory {
  /**
   * The lawful basis of article 6(1) it is processed on; `null` for the default category, which
   * declares none.
   */
  readonly basis: UkLegalBasis | null;
  /**
   * The special categories of data it holds and what they are processed on; `null` for none.
   */
  readonly special: UkSpecialCategories | null;
  /**
   * What it processes criminal data under; `null` for none.
   */
  readonly criminal: UkCriminalData | null;
  /**
   * The exemptions of article 17(3) that keep it past a forgetting; none when erasure reaches it.
   */
  readonly erasureExemptions: readonly ExportedErasureExemption[];
}

/**
 * What the UK GDPR says of an automated decision: what allows it on special categories of data
 * (article 22B), `null` for one on none, which it asks no ground of.
 */
export interface UkGdprAutomatedDecision {
  readonly ground: AutomatedDecisionGround | null;
}

/**
 * What the UK GDPR says of a category a recipient was disclosed, or may receive: its lawful basis,
 * `null` for the default category or one the app no longer has.
 */
export interface UkGdprRecipientCategory {
  readonly basis: UkLegalBasis | null;
}

/**
 * What allows, under chapter V of the UK GDPR, keeping a store under another legal regime than
 * `storage`'s, with the article it rests on.
 */
export interface UkStoreTransfer {
  /**
   * The safeguard the store declares, or `adequacy` in a country of `UK_ADEQUATE_COUNTRIES`.
   */
  readonly safeguard: "adequacy" | UkStoreSafeguard;
  readonly article: string;
  /**
   * The legal regime the store is under, as `regimeOf` names its location.
   */
  readonly regime: LegalRegime;
  /**
   * The partial adequacy decision the store rests on, whose `condition` you verify of the provider
   * keeping it; `null` unless the safeguard is the one of `UK_PARTIAL_ADEQUACY` for its regime.
   */
  readonly partialAdequacy: UkPartialAdequacy | null;
}

/**
 * What the UK GDPR says of where a store keeps data: the transfer keeping it there is; `null` when
 * it is kept where `storage` is, or in the United Kingdom.
 */
export interface UkGdprStore {
  readonly transfer: UkStoreTransfer | null;
}

/**
 * A right of the person over their data under the UK GDPR: those of `PersonalDataRight`, where
 * `human-intervention` is article 22C's, `complaint` is made to the Information Commission (section
 * 165 of the Data Protection Act 2018), and `complaint-to-controller` to whoever runs the app
 * (section 164A).
 */
export type UkPersonalDataRight = PersonalDataRight | "complaint-to-controller";

/**
 * A right the person has under the UK GDPR, with the categories it reaches; `null` for every one of
 * their data.
 */
export interface UkExportedRight {
  readonly right: UkPersonalDataRight;
  /**
   * The article of the UK GDPR that gives it, by its number, or the section of the Data Protection
   * Act 2018, as `DPA 2018, section 165`.
   */
  readonly article: string;
  readonly categories: readonly string[] | null;
}

/**
 * What the UK GDPR says of a person's export as a whole: their rights, each with the categories it
 * reaches, and the article behind each reason a record's `withheld` may name.
 */
export interface UkGdprExport {
  readonly rights: readonly UkExportedRight[];
  readonly withheld: readonly GdprWithholding[];
}

/**
 * What the UK GDPR says of the record of processing activities as a whole: the article that asks
 * for it, and the one behind each reason an export holds a value back for.
 */
export interface UkGdprRecord {
  readonly article: string;
  readonly withheld: readonly GdprWithholding[];
}
