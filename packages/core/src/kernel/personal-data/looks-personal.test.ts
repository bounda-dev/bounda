import { describe, expect, it } from "vitest";
import { kindsNamedBy, looksPersonal } from "./looks-personal.ts";

describe("looksPersonal", () => {
  it.each([
    ["email", "email"],
    ["customerEmail", "email"],
    ["billing_address", "address"],
    ["birthDate", "birth"],
    ["birth_date", "birth"],
    ["birthdate", "birthdate"],
    ["dateOfBirth", "birth"],
    ["firstName", "name"],
    ["firstname", "firstname"],
    ["IPAddress", "ip"],
    ["clientIp", "ip"],
    ["taxId", "taxid"],
    ["customerTaxId", "taxid"],
    ["contact2email", "email"],
    ["_email", "email"],
    ["vat-number", "vatnumber"],
    ["IBAN", "iban"],
    ["licensePlate", "licenseplate"],
    ["latitude", "latitude"],
    ["healthCondition", "health"],
    ["deliveryNote", "note"],
    ["phone2", "phone"],
    ["sexLife", "sex"],
    ["tradeUnion", "tradeunion"],
    ["dnaSample", "dna"],
    ["raceTime", "race"],
    ["criminalRecord", "criminal"],
  ])("reads %s as personal by %s", (field, word) => {
    expect(looksPersonal(field)).toBe(word);
  });

  it.each([
    "orderId",
    "total",
    "sku",
    "invoice",
    "growthRate",
    "latency",
    "cardinality",
    "page",
    "status",
    "quantity",
    "tipAmount",
    "agent_count",
  ])("leaves %s alone", (field) => {
    expect(looksPersonal(field)).toBeNull();
  });

  it("reads the words that say a kind of data as personal too", () => {
    for (const field of ["passportNumber", "iban", "cvc", "latitude", "nationality", "diagnosis"]) {
      expect(looksPersonal(field)).not.toBeNull();
    }
  });
});

describe("kindsNamedBy", () => {
  const HEALTH = ["health", "health-ids"];
  const BIOMETRIC = ["biometric", "biometric-not-identifying"];
  const LOCATION = ["location", "approximate-location"];

  it.each([
    ["healthCondition", "health", HEALTH],
    ["medical_history", "medical", HEALTH],
    ["diagnosis", "diagnosis", HEALTH],
    ["disabilityStatus", "disability", HEALTH],
    ["pregnancy", "pregnancy", HEALTH],
    ["allergy", "allergy", HEALTH],
    ["foodAllergies", "allergies", HEALTH],
    ["medication", "medication", HEALTH],
    ["dnaSample", "dna", ["genetic"]],
    ["geneticMarkers", "genetic", ["genetic"]],
    ["biometricTemplate", "biometric", BIOMETRIC],
    ["ethnicOrigin", "ethnic", ["ethnicity"]],
    ["racialOrigin", "racial", ["ethnicity"]],
    ["ethnicity", "ethnicity", ["ethnicity"]],
    ["religiousBeliefs", "religious", ["beliefs"]],
    ["religion", "religion", ["beliefs"]],
    ["politicalParty", "political", ["political-views"]],
    ["tradeUnion", "tradeunion", ["union-membership"]],
    ["sexuality", "sexuality", ["sexuality"]],
    ["sexualOrientation", "sexualorientation", ["sexuality"]],
    ["sexLife", "sexlife", ["sexuality"]],
    ["criminalRecord", "criminal", ["criminal-records"]],
    ["offenceDate", "offence", ["criminal-records"]],
    ["offense", "offense", ["criminal-records"]],
    ["conviction", "conviction", ["beliefs", "criminal-records"]],
    ["passportNumber", "passport", ["government-ids"]],
    ["ssn", "ssn", ["government-ids"]],
    ["nif", "nif", ["government-ids"]],
    ["nie", "nie", ["government-ids"]],
    ["dni", "dni", ["government-ids"]],
    ["nationalId", "nationalid", ["government-ids"]],
    ["driverLicense", "driverlicense", ["government-ids"]],
    ["tax_id", "taxid", ["government-ids"]],
    ["iban", "iban", ["bank-or-card-numbers"]],
    ["cardNumber", "cardnumber", ["bank-or-card-numbers"]],
    ["bankAccount", "bankaccount", ["bank-or-card-numbers"]],
    ["cvv", "cvv", ["credentials"]],
    ["cardCvc", "cvc", ["credentials"]],
    ["latitude", "latitude", LOCATION],
    ["homeLongitude", "longitude", LOCATION],
    ["geolocation", "geolocation", LOCATION],
    ["gpsTrack", "gps", LOCATION],
    ["nationality", "nationality", ["citizenship-or-immigration"]],
  ])("reads %s by %s", (field, word, kinds) => {
    expect(kindsNamedBy(field)).toEqual([{ word, kinds }]);
  });

  it("reads every word that says a kind of data, in order", () => {
    expect(kindsNamedBy("healthOffence")).toEqual([
      { word: "health", kinds: HEALTH },
      { word: "offence", kinds: ["criminal-records"] },
    ]);
    expect(kindsNamedBy("sexLifeCriminalConviction").map(({ word }) => word)).toEqual([
      "criminal",
      "conviction",
      "sexlife",
    ]);
  });

  it.each([
    "email",
    "raceTime",
    "screenOrientation",
    "sex",
    "gender",
    "fingerprint",
    "healthy",
    "union",
    "card",
    "location",
    "toString",
  ])("reads no kind of data in %s", (field) => {
    expect(kindsNamedBy(field)).toEqual([]);
  });
});
