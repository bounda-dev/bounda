import type { PersonalDataKind } from "../../modules/personal-data-kind.ts";

// Words that name personal data: the identifiers of article 4(1) of the GDPR (a name, an
// identification number, location data, an online identifier, physical, economic or social
// traits) and free text written about someone, besides those of `KINDS`. A field is read word by
// word, and two words at a time, so `birthDate`, `birth_date` and `birthdate` all match while
// `rate` inside `birthRate` never does.
const TERMS: readonly string[] = [
  // Names.
  "name",
  "firstname",
  "lastname",
  "surname",
  "forename",
  "fullname",
  "givenname",
  "familyname",
  "maidenname",
  "nickname",
  "username",
  "initials",
  // Contact.
  "email",
  "mail",
  "phone",
  "mobile",
  "telephone",
  "fax",
  "address",
  "street",
  "city",
  "zip",
  "zipcode",
  "postcode",
  "postalcode",
  // Birth and age.
  "birth",
  "birthday",
  "birthdate",
  "dob",
  "age",
  // Identity documents and numbers.
  "nino",
  "taxnumber",
  "vatnumber",
  "idcard",
  "idnumber",
  "licenseplate",
  // Money.
  "bic",
  "swift",
  "card",
  "accountnumber",
  "salary",
  "income",
  "wage",
  "creditscore",
  // Online and device identifiers.
  "ip",
  "ipaddress",
  "useragent",
  "cookie",
  "deviceid",
  "imei",
  "macaddress",
  "fingerprint",
  // Location.
  "location",
  "lat",
  "lng",
  "lon",
  "geo",
  "coordinates",
  // Physical and social traits.
  "gender",
  "sex",
  "photo",
  "avatar",
  "picture",
  "selfie",
  "signature",
  "voice",
  "height",
  "weight",
  // Two that say special data and also name a contest and a direction, so `KINDS` leaves them out.
  "race",
  "orientation",
  // Free text about someone.
  "note",
  "notes",
  "comment",
  "comments",
  "message",
  "bio",
  "biography",
];

const HEALTH: readonly PersonalDataKind[] = ["health", "health-ids"];
const LOCATION: readonly PersonalDataKind[] = ["location", "approximate-location"];

// Words that, in the name of a field marked personal, say a kind of data some law protects more
// than the rest, as data that reveals it indirectly does (CJEU, C-184/20), with the kinds any of
// which is an answer. `conviction` names a belief as well as a sentence. Only words that are rarely
// anything else in data about a person: a race may be run, and a card may be a loyalty card.
const KINDS: Readonly<Record<string, readonly PersonalDataKind[]>> = {
  health: HEALTH,
  medical: HEALTH,
  diagnosis: HEALTH,
  disability: HEALTH,
  pregnancy: HEALTH,
  allergy: HEALTH,
  allergies: HEALTH,
  medication: HEALTH,
  genetic: ["genetic"],
  dna: ["genetic"],
  biometric: ["biometric", "biometric-not-identifying"],
  ethnicity: ["ethnicity"],
  ethnic: ["ethnicity"],
  racial: ["ethnicity"],
  religion: ["beliefs"],
  religious: ["beliefs"],
  political: ["political-views"],
  tradeunion: ["union-membership"],
  sexuality: ["sexuality"],
  sexualorientation: ["sexuality"],
  sexlife: ["sexuality"],
  conviction: ["beliefs", "criminal-records"],
  criminal: ["criminal-records"],
  offence: ["criminal-records"],
  offense: ["criminal-records"],
  passport: ["government-ids"],
  ssn: ["government-ids"],
  nif: ["government-ids"],
  nie: ["government-ids"],
  dni: ["government-ids"],
  nationalid: ["government-ids"],
  driverlicense: ["government-ids"],
  taxid: ["government-ids"],
  iban: ["bank-or-card-numbers"],
  cardnumber: ["bank-or-card-numbers"],
  bankaccount: ["bank-or-card-numbers"],
  cvv: ["credentials"],
  cvc: ["credentials"],
  latitude: LOCATION,
  longitude: LOCATION,
  geolocation: LOCATION,
  gps: LOCATION,
  nationality: ["citizenship-or-immigration"],
};

const KNOWN = new Set([...TERMS, ...Object.keys(KINDS)]);

const wordsOf = (name: string): readonly string[] =>
  name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
    .split(/[^A-Za-z0-9]|(?<=[A-Za-z])(?=[0-9])|(?<=[0-9])(?=[A-Za-z])/)
    .map((word) => word.toLowerCase());

export interface LooksPersonalFunction {
  (field: string): string | null;
}

const candidatesOf = (field: string): readonly string[] => {
  const words = wordsOf(field);
  return [...words, ...words.slice(1).map((word, index) => `${words[index]}${word}`)];
};

/**
 * The word of a field's name that names personal data, `null` when none does.
 */
export const looksPersonal: LooksPersonalFunction = (field) =>
  candidatesOf(field).find((candidate) => KNOWN.has(candidate)) ?? null;

/**
 * A word of a field's name that says a kind of personal data, and the kinds it may be.
 */
export interface NamedKinds {
  readonly word: string;
  readonly kinds: readonly PersonalDataKind[];
}

export interface KindsNamedByFunction {
  (field: string): readonly NamedKinds[];
}

/**
 * Every word of a field's name that says a kind of personal data, in order.
 */
export const kindsNamedBy: KindsNamedByFunction = (field) =>
  candidatesOf(field).flatMap((word) => {
    const kinds = Object.hasOwn(KINDS, word) ? KINDS[word] : undefined;
    return kinds === undefined ? [] : [{ word, kinds }];
  });
