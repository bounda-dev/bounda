/**
 * A kind of personal data a category holds, as its `holds` names it. Each privacy law deduces from
 * these names what it asks for; two kinds are told apart only where some law treats them
 * differently.
 *
 * Kinds some law protects more than the rest:
 *
 * - `ethnicity`: racial or ethnic origin.
 * - `beliefs`: religious or philosophical.
 * - `political-views`: opinions, parties, activities.
 * - `union-membership`: in a trade union.
 * - `health`: physical or mental, what reveals it included.
 * - `health-ids`: a health insurance's or a patient's number.
 * - `genetic`: from a biological sample or a test of one.
 * - `biometric`: what identifies a person by their body or behaviour, such as a face or fingerprint
 *   template. A photo is `photos-or-recordings` until something makes a template of it.
 * - `biometric-not-identifying`: measured from the body by such means and never used to identify,
 *   such as an age estimated from a face.
 * - `sexuality`: sex life or sexual orientation.
 * - `criminal-records`: convictions and offences, accusations and proceedings for them included.
 * - `administrative-sanctions`: sanctions of an authority for what is no offence, and the
 *   proceedings for them.
 * - `social-assistance`: aid a person gets from public welfare.
 * - `intimate-life`: private life no other kind names, such as a diary or a family conflict.
 * - `government-ids`: the number of an identity card, a passport, a driving licence, a tax or social
 *   security record.
 * - `credentials`: passwords, security codes and answers, a card's code or PIN.
 * - `bank-or-card-numbers`: the number of a bank account or a payment card.
 * - `location`: where a person or their device is, to less than about half a kilometre.
 * - `approximate-location`: the same no finer than that, such as the city an IP address is in.
 * - `citizenship-or-immigration`: nationality, citizenship, visa or residence status.
 * - `private-messages`: what a person writes to others, not to the app or whoever runs it.
 * - `neural`: measured from the nervous system.
 *
 * Ordinary kinds, which a privacy notice may still have to name:
 *
 * - `identifiers`: name, postal and email address, phone, account name, IP address, device id.
 * - `demographics`: age, gender, marital status, household.
 * - `finances`: income, debts, credit score.
 * - `purchases`: what a person bought, asked for or considered.
 * - `online-activity`: browsing, searches, use of a site or an app.
 * - `photos-or-recordings`: image, audio, video.
 * - `employment`: job, employer, work history.
 * - `education`: studies, grades.
 * - `inferences`: what the app works out of a person's preferences, traits or behaviour.
 */
export type PersonalDataKind =
  | "ethnicity"
  | "beliefs"
  | "political-views"
  | "union-membership"
  | "health"
  | "health-ids"
  | "genetic"
  | "biometric"
  | "biometric-not-identifying"
  | "sexuality"
  | "criminal-records"
  | "administrative-sanctions"
  | "social-assistance"
  | "intimate-life"
  | "government-ids"
  | "credentials"
  | "bank-or-card-numbers"
  | "location"
  | "approximate-location"
  | "citizenship-or-immigration"
  | "private-messages"
  | "neural"
  | "identifiers"
  | "demographics"
  | "finances"
  | "purchases"
  | "online-activity"
  | "photos-or-recordings"
  | "employment"
  | "education"
  | "inferences";

/**
 * Every kind of personal data a category's `holds` may name.
 */
export const PERSONAL_DATA_KINDS: readonly PersonalDataKind[] = [
  "ethnicity",
  "beliefs",
  "political-views",
  "union-membership",
  "health",
  "health-ids",
  "genetic",
  "biometric",
  "biometric-not-identifying",
  "sexuality",
  "criminal-records",
  "administrative-sanctions",
  "social-assistance",
  "intimate-life",
  "government-ids",
  "credentials",
  "bank-or-card-numbers",
  "location",
  "approximate-location",
  "citizenship-or-immigration",
  "private-messages",
  "neural",
  "identifiers",
  "demographics",
  "finances",
  "purchases",
  "online-activity",
  "photos-or-recordings",
  "employment",
  "education",
  "inferences",
];

/**
 * The kinds article 9(1) of the GDPR calls special categories of personal data, which it forbids
 * processing unless a condition of article 9(2) lifts the prohibition. Biometric data is one when
 * processed to identify a person uniquely, as `biometric` says, and `health-ids` are data
 * concerning health (recital 35).
 */
export type SpecialCategoryKind =
  | "ethnicity"
  | "beliefs"
  | "political-views"
  | "union-membership"
  | "health"
  | "health-ids"
  | "genetic"
  | "biometric"
  | "sexuality";

/**
 * Every kind article 9(1) of the GDPR calls special.
 */
export const SPECIAL_CATEGORY_KINDS: readonly SpecialCategoryKind[] = [
  "ethnicity",
  "beliefs",
  "political-views",
  "union-membership",
  "health",
  "health-ids",
  "genetic",
  "biometric",
  "sexuality",
];

// What article 10 of the GDPR allows only under official authority or a law.
export type CriminalDataKind = "criminal-records";

export const CRIMINAL_DATA_KINDS: readonly CriminalDataKind[] = ["criminal-records"];
